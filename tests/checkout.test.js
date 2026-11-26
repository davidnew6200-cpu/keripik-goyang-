// Checkout: form validation, duplicate protection, price tampering, stock reservation, the go-live gate,
// discount codes, shipping, order lookup and WhatsApp support links.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { boot, orderBody, product, bundle, KEY, stockOf, address, customer, openShop, PEDAS, MANIS, TEST_PRICE } from "./helpers/harness.js";
import { setSettings } from "../server/lib/settings.js";
import { whatsappLinks } from "../server/lib/wa.js";

describe("checkout", () => {
  let t;
  let c;
  beforeEach(async () => {
    t = await boot();
    c = t.client();
  });
  afterEach(() => t.close());

  const place = (items, extra) => c.post("/api/orders", orderBody(items, extra));
  const orderCount = () => t.db.prepare("SELECT COUNT(*) AS n FROM orders").get().n;

  describe("the go-live gate", () => {
    it("a fresh install is closed: no prices, no stock, so nothing can be ordered", async () => {
      const fresh = await boot({ open: false });
      try {
        const fc = fresh.client();
        const store = (await fc.get("/api/store")).json;
        assert.equal(store.orderingOpen, false);
        const r = await fc.post("/api/orders", orderBody([product(PEDAS, 1)]));
        assert.equal(r.status, 503);
        assert.equal(r.json.error.code, "ordering_closed");
        assert.equal(fresh.db.prepare("SELECT COUNT(*) AS n FROM orders").get().n, 0);
        const cat = (await fc.get("/api/catalog")).json;
        assert.ok(cat.products.every((p) => p.price === null), "no price is invented");
      } finally {
        await fresh.close();
      }
    });

    it("switching ordering off closes checkout even when everything else is ready", async () => {
      setSettings(t.db, { ordering_enabled: false });
      assert.equal((await place([product(PEDAS)])).status, 503);
      setSettings(t.db, { ordering_enabled: true });
      assert.equal((await place([product(PEDAS)])).status, 201);
    });

    it("an unmet requirement (a missing price) closes ordering again", async () => {
      t.db.prepare("UPDATE products SET price = NULL WHERE sku = ?").run(PEDAS);
      assert.equal((await c.get("/api/store")).json.orderingOpen, false);
      assert.equal((await place([product(MANIS)])).status, 503);
    });
  });

  describe("form validation (server side)", () => {
    const bad = async (patch, field) => {
      const body = orderBody([product(PEDAS)]);
      for (const [path, value] of Object.entries(patch)) {
        const parts = path.split(".");
        let o = body;
        for (const p of parts.slice(0, -1)) o = o[p];
        if (value === undefined) delete o[parts.at(-1)];
        else o[parts.at(-1)] = value;
      }
      const r = await c.post("/api/orders", body);
      assert.equal(r.status, 400, JSON.stringify(patch));
      if (field) assert.equal(r.json.error.details?.field, field, JSON.stringify(patch));
      assert.equal(orderCount(), 0, "an invalid order creates nothing");
      return r;
    };

    it("rejects missing or bad names, phones, e-mails, addresses, postal codes and provinces", async () => {
      await bad({ "customer.name": undefined }, "customer.name");
      await bad({ "customer.name": "A" }, "customer.name");
      await bad({ "customer.phone": "12345" }, "customer.phone");
      await bad({ "customer.phone": "+1 415 555 0100" }, "customer.phone");
      await bad({ "customer.phone": "0212345678" }, "customer.phone"); // a landline is not WhatsApp
      await bad({ "customer.email": "not-an-email" }, "customer.email");
      await bad({ "address.line": "Jl." }, "address.line");
      await bad({ "address.province": "Atlantis" }, "address.province");
      await bad({ "address.postalCode": "6028" }, "address.postalCode");
      await bad({ "address.postalCode": "6028A" }, "address.postalCode");
      await bad({ "address.city": undefined }, "address.city");
      await bad({ "address.district": undefined }, "address.district");
    });

    it("requires consent, a payment method, a shipping option and an idempotency key", async () => {
      await bad({ consent: false }, "consent");
      await bad({ paymentMethod: "bitcoin" }, "paymentMethod");
      await bad({ shippingRateId: undefined }, "shippingRateId");
      await bad({ idempotencyKey: "short" }, "idempotencyKey");
    });

    it("rejects an empty cart and silently refuses bots that fill the hidden field", async () => {
      assert.equal((await c.post("/api/orders", orderBody([]))).status, 400);
      const r = await c.post("/api/orders", { ...orderBody([product(PEDAS)]), website: "http://spam.example" });
      assert.equal(r.status, 400);
      assert.equal(orderCount(), 0);
    });

    it("accepts every common way of writing the same Indonesian number, stored as 62...", async () => {
      for (const phone of ["0812 3456 7890", "+62 812-3456-7890", "6281234567890", "81234567890"]) {
        const r = await place([product(PEDAS)], { customer: { ...customer, phone } });
        assert.equal(r.status, 201, phone);
      }
      const stored = t.db.prepare("SELECT DISTINCT customer_phone AS p FROM orders").all();
      assert.deepEqual(stored.map((x) => x.p), ["6281234567890"]);
    });

    it("rejects shipping that does not apply to the destination", async () => {
      // rate 2 ("Kilat") exists only for Jawa Timur
      const r = await place([product(PEDAS)], { shippingRateId: 2, address: { ...address, province: "Bali", city: "Denpasar" } });
      assert.equal(r.status, 400);
      assert.equal(r.json.error.code, "cart_invalid");
    });

    it("rejects a payment method that is not enabled", async () => {
      setSettings(t.db, { payment_methods: { qris: false, bca_va: true, manual_transfer: false } });
      const r = await place([product(PEDAS)], { paymentMethod: "qris" });
      assert.equal(r.status, 400);
      assert.equal(r.json.error.code, "method_unavailable");
    });

    it("a method outside its amount limits is refused (QRIS maximum 10,000,000)", async () => {
      t.db.prepare("UPDATE products SET price = 500000 WHERE sku = ?").run(PEDAS);
      const items = [product(PEDAS, 25)]; // 12.5 million
      const q = (await c.post("/api/cart/quote", { items, destination: { province: "Jawa Timur", city: "Surabaya" }, shippingRateId: 1 })).json;
      assert.equal(q.paymentMethods.find((m) => m.id === "qris").usable, false);
      assert.match(q.paymentMethods.find((m) => m.id === "qris").reason, /Maksimum/);
      assert.equal(q.paymentMethods.find((m) => m.id === "bca_va").usable, true);
      assert.equal((await place(items, { paymentMethod: "qris" })).status, 400);
      assert.equal((await place(items, { paymentMethod: "bca_va" })).status, 201);
    });
  });

  describe("prices cannot be tampered with", () => {
    it("the browser's prices, totals and pack counts are ignored; the server recomputes everything", async () => {
      const body = orderBody([{ type: "product", sku: PEDAS, qty: 2, unitPrice: 1, lineTotal: 2, price: 1 }], { total: 1, subtotal: 1, shippingFee: 0, discountAmount: 99999 });
      const r = await c.post("/api/orders", body);
      assert.equal(r.status, 201);
      assert.equal(r.json.order.subtotal, 2 * TEST_PRICE.pedas);
      assert.equal(r.json.order.shippingFee, 15000);
      assert.equal(r.json.order.total, 2 * TEST_PRICE.pedas + 15000);
      assert.equal(r.json.payment.amount, r.json.order.total, "the gateway is asked for the server-computed total");
      assert.equal(t.mock.chargeCalls()[0].body.transaction_details.gross_amount, 2 * TEST_PRICE.pedas + 15000);
    });
  });

  describe("orders, duplicates and stock", () => {
    it("creates an order with a snapshot of every line, the composition and the right totals", async () => {
      const r = await place([product(PEDAS, 1), bundle("trio", "A", 1), bundle("duo", "A", 1)], { paymentMethod: "bca_va" });
      assert.equal(r.status, 201);
      const o = r.json.order;
      assert.match(o.code, /^KG-\d{6}-[A-HJ-NP-Z2-9]{5}$/);
      assert.equal(o.status, "pending_payment");
      assert.equal(o.items.length, 3);
      assert.deepEqual(o.items[1].composition, [{ name: "Pedas Nampol", qty: 2 }, { name: "Manis Ngegas", qty: 1 }]);
      assert.equal(o.subtotal, TEST_PRICE.pedas + 58000 + 38000);
      assert.equal(o.bundleSavings, 8000);
      assert.equal(o.total, o.subtotal + 15000 + 4 * 3000);
      assert.deepEqual(stockOf(t.db, PEDAS), { on_hand: 100, reserved: 1 + 2 + 1 });
      assert.deepEqual(stockOf(t.db, MANIS), { on_hand: 100, reserved: 1 + 1 });
      assert.equal(r.json.customer, undefined);
      assert.equal(o.customer.phoneMasked, "••••7890");
    });

    it("the same idempotency key never creates a second order or reserves stock twice", async () => {
      const body = orderBody([bundle("duo", "A")]);
      const first = await c.post("/api/orders", body);
      const second = await c.post("/api/orders", body);
      assert.equal(second.status, 201);
      assert.equal(second.json.order.code, first.json.order.code);
      assert.equal(second.json.replayed, true);
      assert.equal(orderCount(), 1);
      assert.deepEqual(stockOf(t.db, PEDAS), { on_hand: 100, reserved: 1 });
      assert.equal(t.mock.chargeCalls().length, 1, "no second payment was created either");
    });

    it("a double-click (five identical requests at once) still creates exactly one order", async () => {
      const body = orderBody([product(PEDAS, 2)], { paymentMethod: "manual_transfer" });
      const results = await Promise.all(Array.from({ length: 5 }, () => c.post("/api/orders", body)));
      assert.ok(results.every((r) => r.status === 201));
      assert.equal(new Set(results.map((r) => r.json.order.code)).size, 1);
      assert.equal(orderCount(), 1);
      assert.deepEqual(stockOf(t.db, PEDAS), { on_hand: 100, reserved: 2 });
    });

    it("two different shoppers racing for the last pack: exactly one wins, nothing is oversold", async () => {
      t.db.prepare("UPDATE stock SET on_hand = 1, reserved = 0 WHERE sku = ?").run(PEDAS);
      const [a, b] = await Promise.all([place([product(PEDAS, 1)], { paymentMethod: "manual_transfer" }), place([product(PEDAS, 1)], { paymentMethod: "manual_transfer" })]);
      const statuses = [a.status, b.status];
      assert.equal(statuses.filter((s) => s === 201).length, 1, `exactly one order is accepted, got ${statuses}`);
      assert.ok(statuses.some((s) => s === 400 || s === 409), "the other shopper is told the pack is gone");
      assert.equal(orderCount(), 1);
      assert.deepEqual(stockOf(t.db, PEDAS), { on_hand: 1, reserved: 1 });
    });

    it("the whole order is refused when one product is short, and nothing stays reserved", async () => {
      t.db.prepare("UPDATE stock SET on_hand = 1, reserved = 0 WHERE sku = ?").run(MANIS);
      const r = await place([product(PEDAS, 3), product(MANIS, 2)]);
      assert.equal(r.status, 400);
      assert.equal(orderCount(), 0);
      assert.deepEqual(stockOf(t.db, PEDAS), { on_hand: 100, reserved: 0 });
      assert.deepEqual(stockOf(t.db, MANIS), { on_hand: 1, reserved: 0 });
    });

    it("the customer can cancel an unpaid order, which releases the stock and cancels the gateway payment", async () => {
      const r = await place([bundle("family", "B")]);
      const { code } = r.json.order;
      assert.deepEqual(stockOf(t.db, PEDAS), { on_hand: 100, reserved: 3 });
      const gwId = t.mock.lastGatewayId();
      const cancel = await c.post(`/api/orders/${code}/cancel?t=${r.json.token}`, {});
      assert.equal(cancel.status, 200);
      assert.equal(cancel.json.order.status, "cancelled");
      assert.deepEqual(stockOf(t.db, PEDAS), { on_hand: 100, reserved: 0 });
      assert.equal(t.mock.txs.get(gwId).transaction_status, "cancel");
      assert.equal((await c.post(`/api/orders/${code}/cancel?t=${r.json.token}`, {})).status, 409, "cannot cancel twice");
    });
  });

  describe("shipping, discounts and fees", () => {
    const quote = async (extra) => (await c.post("/api/cart/quote", { items: [bundle("duo", "A", 2)], destination: { province: "Jawa Timur", city: "Surabaya" }, shippingRateId: 1, ...extra })).json;

    it("shipping options come only from the owner's rates, cheapest first, matched to the province", async () => {
      const east = await quote();
      assert.deepEqual(east.shipping.options.map((o) => o.label), ["TEST Reguler", "TEST Kilat"]);
      assert.equal(east.shipping.options[0].fee, 15000 + 2 * 3000); // 4 packs: 2 in the base, 2 extra
      const bali = await quote({ destination: { province: "Bali", city: "Denpasar" } });
      assert.deepEqual(bali.shipping.options.map((o) => o.label), ["TEST Reguler"]);
      t.db.prepare("DELETE FROM shipping_rates").run();
      const none = await quote();
      assert.equal(none.shipping.options.length, 0);
      assert.ok(none.issues.some((i) => i.code === "shipping_unavailable"));
      assert.equal(none.canCheckout, false);
    });

    it("a city-specific rate beats a province rate for the same courier service", async () => {
      t.db.prepare("INSERT INTO shipping_rates (courier, service, province, city, base_fee, base_packs, extra_fee) VALUES ('TEST', 'Reguler', 'Jawa Timur', 'Surabaya', 8000, 4, 1000)").run();
      const q = await quote({ shippingRateId: 3 });
      const reguler = q.shipping.options.find((o) => o.label === "TEST Reguler");
      assert.equal(reguler.id, 3);
      assert.equal(reguler.fee, 8000);
    });

    it("free shipping applies at the owner's threshold, and not below it", async () => {
      setSettings(t.db, { free_shipping_min: 80000 });
      const below = await quote({ items: [bundle("duo", "A", 1)] }); // 38,000
      assert.equal(below.shipping.fee, 15000);
      const above = await quote({ items: [bundle("duo", "A", 3)] }); // 114,000
      assert.equal(above.shipping.fee, 0);
      assert.equal(above.total, above.subtotal);
    });

    it("a service fee is added only if the owner sets one", async () => {
      assert.equal((await quote()).serviceFee, 0);
      setSettings(t.db, { service_fee: 1000 });
      const q = await quote();
      assert.equal(q.serviceFee, 1000);
      assert.equal(q.total, q.subtotal + q.shipping.fee + 1000);
    });

    it("discount codes: percent (with cap), fixed, free shipping, minimum, dates, usage limit, case-insensitive", async () => {
      const add = (code, type, value, extra = {}) =>
        t.db.prepare("INSERT INTO discount_codes (code, type, value, min_subtotal, max_uses, max_discount, starts_at, ends_at, enabled) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)").run(code, type, value, extra.min ?? 0, extra.uses ?? null, extra.cap ?? null, extra.starts ?? null, extra.ends ?? null);
      add("HEMAT10", "percent", 10, { cap: 5000 });
      add("POTONG7", "amount", 7000, { min: 100000 });
      add("ONGKIRGRATIS", "free_shipping", 0);
      add("LALU", "percent", 50, { ends: "2020-01-01T00:00:00Z" });
      add("BESOK", "percent", 50, { starts: "2999-01-01T00:00:00Z" });
      add("SEKALI", "amount", 1000, { uses: 1 });

      let q = await quote({ discountCode: "hemat10" });
      assert.equal(q.discountAmount, 5000, "10% of 76,000 is 7,600 but the cap is 5,000");
      assert.equal(q.total, q.subtotal - 5000 + q.shipping.fee);
      q = await quote({ discountCode: "POTONG7" });
      assert.equal(q.discount.ok, false, "76,000 is below the 100,000 minimum");
      q = await quote({ items: [bundle("duo", "A", 3)], discountCode: "POTONG7" });
      assert.equal(q.discountAmount, 7000);
      q = await quote({ discountCode: "ONGKIRGRATIS" });
      assert.equal(q.shipping.fee, 0);
      for (const code of ["LALU", "BESOK", "TIDAKADA"]) assert.equal((await quote({ discountCode: code })).discount.ok, false, code);

      const first = await place([bundle("duo", "A")], { discountCode: "SEKALI" });
      assert.equal(first.status, 201);
      assert.equal(first.json.order.discountAmount, 1000);
      const second = await place([bundle("duo", "A")], { discountCode: "SEKALI" });
      assert.equal(second.status, 400);
      assert.equal(second.json.error.code, "discount_invalid");
      assert.equal(t.db.prepare("SELECT uses FROM discount_codes WHERE code = 'SEKALI'").get().uses, 1);
      assert.equal((await place([bundle("duo", "A")], { discountCode: "NOPE" })).status, 400, "an invalid code blocks the order instead of silently ignoring it");
    });
  });

  describe("looking an order up", () => {
    it("works with the order code plus the WhatsApp number, in any writing of the number", async () => {
      const r = await place([product(PEDAS)], { paymentMethod: "manual_transfer" });
      const { code } = r.json.order;
      for (const phone of ["0812 3456 7890", "+6281234567890", "81234567890"]) {
        const l = await c.post("/api/orders/lookup", { code: code.toLowerCase(), phone });
        assert.equal(l.status, 200, phone);
        assert.equal(l.json.order.code, code);
      }
    });

    it("gives the same 'not found' for a wrong number, a wrong token and an unknown code", async () => {
      const r = await place([product(PEDAS)], { paymentMethod: "manual_transfer" });
      const { code } = r.json.order;
      const answers = [
        await c.post("/api/orders/lookup", { code, phone: "0899 0000 1111" }),
        await c.post("/api/orders/lookup", { code: "KG-000000-AAAAA", phone: "0812 3456 7890" }),
        await c.get(`/api/orders/${code}?t=wrong-token-value`),
        await c.get(`/api/orders/${code}`),
      ];
      for (const a of answers) assert.equal(a.status, 404);
      assert.equal(new Set(answers.slice(0, 2).map((a) => a.json.error.message)).size, 1);
    });

    it("never exposes the full phone number, the street address or the token of other orders", async () => {
      const r = await place([product(PEDAS)], { paymentMethod: "manual_transfer" });
      const text = JSON.stringify(r.json);
      assert.ok(!text.includes("6281234567890") && !text.includes("Jl. Mawar"));
      assert.equal(r.json.order.destination, "Kota Surabaya, Jawa Timur");
    });
  });

  describe("WhatsApp support", () => {
    it("every order response carries the five official message links with the real order number", async () => {
      const r = await place([product(PEDAS)], { paymentMethod: "manual_transfer" });
      const wa = r.json.whatsapp;
      const { code } = r.json.order;
      assert.equal(wa.number, "6285235794884");
      for (const key of ["general", "website", "order", "payment", "complaint"]) assert.ok(wa[key].startsWith("https://wa.me/6285235794884?text="), key);
      assert.equal(decodeURIComponent(wa.order.split("text=")[1]), `Halo Keripik Goyang, saya mengalami kendala pada pesanan saya. Nomor pesanan: ${code}. Mohon bantuannya.`);
      assert.equal(decodeURIComponent(wa.payment.split("text=")[1]), `Halo Keripik Goyang, saya mengalami kendala saat melakukan pembayaran. Nomor pesanan: ${code}.`);
      assert.equal(decodeURIComponent(wa.complaint.split("text=")[1]), `Halo Keripik Goyang, saya ingin menyampaikan keluhan terkait pesanan saya. Nomor pesanan: ${code}.`);
    });

    it("the general and website messages are exactly as specified, and /api/store exposes them", async () => {
      const store = (await c.get("/api/store")).json;
      assert.equal(decodeURIComponent(store.whatsapp.general.split("text=")[1]), "Halo Keripik Goyang, saya ingin bertanya mengenai produk dan pemesanan.");
      assert.equal(decodeURIComponent(store.whatsapp.website.split("text=")[1]), "Halo Keripik Goyang, saya mengalami masalah ketika menggunakan website. Mohon bantuannya.");
      assert.equal(whatsappLinks("6285235794884").number, "6285235794884");
    });
  });
});

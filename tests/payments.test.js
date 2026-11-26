// Payments against the mock Midtrans: QRIS, BCA virtual account, signed notifications (valid, forged, duplicated,
// out of order, lying), failure, expiry, late payment, refunds, gateway outage, and manual transfer with proofs.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { boot, orderBody, product, bundle, stockOf, SERVER_KEY, TEST_PRICE, PEDAS, MANIS } from "./helpers/harness.js";
import { tx } from "../server/lib/db.js";
import * as orders from "../server/lib/orders.js";
import { sniffImage } from "../server/lib/payments/service.js";
import { mapState } from "../server/lib/payments/midtrans.js";
import { createLogger } from "../server/lib/logger.js";
import { METHODS, methodStatus } from "../server/lib/payments/methods.js";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(400, 7)]);
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(400, 9)]);

describe("payment states and helpers", () => {
  it("maps Midtrans statuses the way the documentation says", () => {
    assert.equal(mapState({ transaction_status: "settlement", status_code: "200", fraud_status: "accept" }), "paid");
    assert.equal(mapState({ transaction_status: "settlement", status_code: "200" }), "paid"); // bank transfer and QRIS carry no fraud_status
    assert.equal(mapState({ transaction_status: "capture", status_code: "200", fraud_status: "accept" }), "paid");
    assert.equal(mapState({ transaction_status: "settlement", status_code: "201" }), "pending", "status_code must be 200 to count as paid");
    assert.equal(mapState({ transaction_status: "settlement", status_code: "200", fraud_status: "challenge" }), "challenge");
    assert.equal(mapState({ transaction_status: "settlement", status_code: "200", fraud_status: "deny" }), "failed");
    assert.equal(mapState({ transaction_status: "pending", status_code: "201" }), "pending");
    assert.equal(mapState({ transaction_status: "expire", status_code: "407" }), "expired");
    assert.equal(mapState({ transaction_status: "cancel", status_code: "200" }), "cancelled");
    assert.equal(mapState({ transaction_status: "deny", status_code: "202" }), "failed");
    assert.equal(mapState({ transaction_status: "refund", status_code: "200" }), "refunded");
    assert.equal(mapState({ transaction_status: "partial_refund", status_code: "200" }), "partial_refund");
    assert.equal(mapState({ transaction_status: "something_new", status_code: "200" }), "unknown");
  });

  it("recognises uploads by their first bytes, not by what the browser says", () => {
    assert.equal(sniffImage(PNG).ext, "png");
    assert.equal(sniffImage(JPG).ext, "jpg");
    assert.equal(sniffImage(Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 "), Buffer.alloc(300)])).ext, "webp");
    assert.equal(sniffImage(Buffer.from("%PDF-1.7\n" + "x".repeat(300))).ext, "pdf");
    assert.equal(sniffImage(Buffer.from("<script>alert(1)</script>" + " ".repeat(300))), null);
    assert.equal(sniffImage(Buffer.from("MZ" + "x".repeat(300))), null);
  });

  it("each method is only available when enabled, configured, and within its documented limits", () => {
    const cfgWith = { midtrans: { serverKey: "k" } };
    const cfgWithout = { midtrans: { serverKey: "" } };
    const all = { qris: true, bca_va: true, bni_va: true, bri_va: true, manual_transfer: true };
    const settings = { payment_methods: all, bank_account_number: "123", bank_account_holder: "X" };
    const by = (cfg, s, amount) => Object.fromEntries(methodStatus(cfg, s, amount).map((m) => [m.id, m]));
    assert.equal(by(cfgWith, settings, 5000).bca_va.usable, false, "BCA VA minimum is 10,000");
    assert.equal(by(cfgWith, settings, 5000).qris.usable, true);
    assert.equal(by(cfgWith, settings, 10_000_001).qris.usable, false, "QRIS maximum is 10,000,000");
    assert.equal(by(cfgWith, { ...settings, payment_methods: { ...all, qris: false } }, 50000).qris.usable, false, "disabled by the owner");
    assert.equal(by(cfgWithout, settings, 50000).qris.usable, false, "no gateway key on the server");
    assert.match(by(cfgWithout, settings, 50000).qris.reason, /belum dikonfigurasi/);
    assert.equal(by(cfgWithout, settings, 50000).manual_transfer.usable, true, "manual transfer does not need the gateway");
    assert.equal(by(cfgWith, { ...settings, bank_account_number: null }, 50000).manual_transfer.usable, false, "no bank account yet");
    assert.ok(Object.keys(METHODS).every((id) => ["qris", "bca_va", "bni_va", "bri_va", "manual_transfer"].includes(id)), "no e-wallet is offered that is not built");
  });

  it("the logger never prints secrets or personal contact data", () => {
    let out = "";
    const log = createLogger({ level: "debug", stream: { write: (s) => (out += s) } });
    log.info("x", { serverKey: SERVER_KEY, authorization: "Basic QUJDREVGRw", phone: "081234567890", email: "rahasia@contoh.test", customer_name: "Budiman Rahasia", token: "t0k3n-rahasia-77", signature_key: "SIGVALUE-5521", nested: { password: "kata-sandi-9", ok: 1 } });
    for (const secret of [SERVER_KEY, "QUJDREVGRw", "081234567890", "rahasia@contoh.test", "Budiman", "t0k3n-rahasia-77", "SIGVALUE-5521", "kata-sandi-9"]) assert.ok(!out.includes(secret), `leaked ${secret}`);
    assert.ok(out.includes('"ok":1'), "ordinary fields are still logged");
  });
});

describe("gateway payments", () => {
  let t;
  let c;
  beforeEach(async () => {
    t = await boot();
    c = t.client();
  });
  afterEach(() => t.close());

  const place = async (items, method = "qris", extra = {}) => {
    const r = await c.post("/api/orders", orderBody(items, { paymentMethod: method, ...extra }));
    assert.equal(r.status, 201, JSON.stringify(r.json));
    return r.json;
  };
  const row = (code) => ({ ...t.db.prepare("SELECT status, attention, stock_state, cancel_reason FROM orders WHERE code = ?").get(code) });
  const payments = (code) => t.db.prepare("SELECT * FROM payments WHERE order_id = (SELECT id FROM orders WHERE code = ?) ORDER BY id").all(code);
  const gw = (code, n = 1) => `${code}-${n}`;
  const view = async (r) => (await c.get(`/api/orders/${r.order.code}?t=${r.token}`)).json;

  describe("QRIS", () => {
    it("creates a charge exactly as Midtrans documents it, with the server-computed amount", async () => {
      const r = await place([bundle("duo", "A")]);
      const call = t.mock.chargeCalls()[0];
      assert.equal(call.authorized, true, "Basic auth with the server key");
      assert.equal(call.body.payment_type, "qris");
      assert.deepEqual(call.body.qris, { acquirer: "gopay" });
      assert.equal(call.body.transaction_details.order_id, gw(r.order.code));
      assert.equal(call.body.transaction_details.gross_amount, r.order.total);
      assert.ok(Number.isInteger(call.body.transaction_details.gross_amount));
      assert.deepEqual(call.body.custom_expiry, { expiry_duration: 30, unit: "minute" });
      assert.equal(r.payment.kind, "qr");
      assert.equal(r.payment.status, "pending");
      assert.equal(r.payment.amount, r.order.total);
      assert.ok(Date.parse(r.payment.expiresAt) > Date.now());
      assert.equal(r.payment.qr.available, true);
    });

    it("shows the QR image through our server (the browser never talks to Midtrans) and refuses a wrong token", async () => {
      const r = await place([product(PEDAS)]);
      assert.ok(!r.payment.qr.imageUrl.includes(r.token) && !r.payment.qr.imageUrl.includes("?"), "the token is not in the image address, so it cannot reach access logs");
      const img = await fetch(`${t.base}${r.payment.qr.imageUrl}`, { headers: { "X-Order-Token": r.token } });
      assert.equal(img.status, 200);
      assert.equal(img.headers.get("content-type"), "image/png");
      assert.deepEqual([...new Uint8Array(await img.arrayBuffer()).slice(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
      assert.equal(t.mock.calls.filter((x) => x.path.includes("/qr-code")).every((x) => x.authorized), true);
      assert.equal((await fetch(`${t.base}${r.payment.qr.imageUrl}`, { headers: { "X-Order-Token": "wrong-token-value" } })).status, 404);
      assert.equal((await fetch(`${t.base}${r.payment.qr.imageUrl}`)).status, 404, "no token at all");
      assert.equal((await fetch(`${t.base}${r.payment.qr.imageUrl}?t=${r.token}`)).status, 200, "the query form still works for older links");
      assert.ok(!JSON.stringify(r).includes("api.sandbox.midtrans") && !JSON.stringify(r).includes(t.mock.url), "no gateway address is sent to the browser");
    });

    it("never fetches a QR from anywhere but the Midtrans host", async () => {
      const r = await place([product(PEDAS)]);
      t.db.prepare("UPDATE payments SET qr_url = 'http://evil.example/qr.png' WHERE order_id = (SELECT id FROM orders WHERE code = ?)").run(r.order.code);
      const before = t.mock.calls.length;
      assert.equal((await fetch(`${t.base}${r.payment.qr.imageUrl}`, { headers: { "X-Order-Token": r.token } })).status, 502);
      assert.equal(t.mock.calls.length, before);
    });

    it("a verified settlement notification marks the order paid and deducts stock from the right variants", async () => {
      const r = await place([bundle("trio", "A"), product(MANIS, 1)]); // 2 Pedas + 2 Manis in total
      assert.deepEqual(stockOf(t.db, PEDAS), { on_hand: 100, reserved: 2 });
      t.mock.settle(gw(r.order.code));
      const n = await t.mock.notify(gw(r.order.code));
      assert.equal(n.status, 200);
      assert.equal(n.json.result, "paid");
      assert.deepEqual(row(r.order.code), { status: "paid", attention: null, stock_state: "committed", cancel_reason: null });
      assert.deepEqual(stockOf(t.db, PEDAS), { on_hand: 98, reserved: 0 });
      assert.deepEqual(stockOf(t.db, MANIS), { on_hand: 98, reserved: 0 });
      assert.equal(payments(r.order.code)[0].status, "paid");
      const v = await view(r);
      assert.equal(v.order.status, "paid");
      assert.ok(v.order.timeline.some((e) => e.text === "Pembayaran diterima"));
    });

    it("rejects notifications with a wrong or missing signature and changes nothing", async () => {
      const r = await place([product(PEDAS)]);
      t.mock.settle(gw(r.order.code));
      const wrongKey = crypto.createHash("sha512").update(`${gw(r.order.code)}200${r.order.total}.00wrong-key`).digest("hex");
      for (const signature of [wrongKey, "a".repeat(128), "short", ""]) {
        const n = await t.mock.notify(gw(r.order.code), { signature });
        assert.ok([400, 401].includes(n.status), `signature ${signature.slice(0, 10)}: ${n.status}`);
      }
      // a body without a signature at all, and a body that is not JSON
      const body = t.mock.notificationBody(gw(r.order.code));
      delete body.signature_key;
      assert.equal((await fetch(t.mock.webhookUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).status, 400);
      assert.equal((await fetch(t.mock.webhookUrl, { method: "POST", body: "not json" })).status, 400);
      assert.equal(row(r.order.code).status, "pending_payment", "a forged notification must not pay an order");
      assert.deepEqual(stockOf(t.db, PEDAS), { on_hand: 100, reserved: 1 });
    });

    it("a signed notification claiming 'settlement' is not believed when the gateway says pending", async () => {
      const r = await place([product(PEDAS)]);
      // the gateway still says pending; the notification (validly signed, e.g. replayed or premature) says settlement
      const n = await t.mock.notify(gw(r.order.code), { statusOverride: "settlement" });
      assert.equal(n.status, 200);
      assert.equal(n.json.result, "pending");
      assert.equal(row(r.order.code).status, "pending_payment");
    });

    it("an amount that differs from the bill is flagged for the owner and is NOT marked paid", async () => {
      const r = await place([product(PEDAS)]);
      t.mock.txs.get(gw(r.order.code)).gross_amount = "1.00";
      t.mock.settle(gw(r.order.code));
      const n = await t.mock.notify(gw(r.order.code));
      assert.equal(n.json.result, "amount_mismatch");
      assert.deepEqual(row(r.order.code), { status: "pending_payment", attention: "amount_mismatch", stock_state: "reserved", cancel_reason: null });
    });

    it("duplicate notifications are harmless: the stock is deducted once and the second one is recognised", async () => {
      const r = await place([product(PEDAS, 2)]);
      t.mock.settle(gw(r.order.code));
      const [a, b, d] = [await t.mock.notify(gw(r.order.code)), await t.mock.notify(gw(r.order.code)), await t.mock.notify(gw(r.order.code))];
      assert.equal(a.json.result, "paid");
      assert.equal(b.json.duplicate, true);
      assert.equal(d.json.duplicate, true);
      assert.deepEqual(stockOf(t.db, PEDAS), { on_hand: 98, reserved: 0 });
      assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM payment_events WHERE processed_at IS NOT NULL").get().n, 1);
      assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM order_events WHERE type = 'status:paid'").get().n, 1);
    });

    it("simultaneous duplicate notifications still pay and deduct only once", async () => {
      const r = await place([product(PEDAS, 3)]);
      t.mock.settle(gw(r.order.code));
      const results = await Promise.all(Array.from({ length: 6 }, () => t.mock.notify(gw(r.order.code))));
      assert.ok(results.every((x) => x.status === 200));
      assert.deepEqual(stockOf(t.db, PEDAS), { on_hand: 97, reserved: 0 });
      assert.equal(row(r.order.code).status, "paid");
    });

    it("out-of-order delivery is safe: a 'pending' notification arriving after settlement changes nothing", async () => {
      const r = await place([product(PEDAS)]);
      t.mock.settle(gw(r.order.code));
      await t.mock.notify(gw(r.order.code));
      const late = await t.mock.notify(gw(r.order.code), { statusOverride: "pending", statusCode: "201" });
      assert.equal(late.status, 200);
      assert.equal(row(r.order.code).status, "paid");
      assert.deepEqual(stockOf(t.db, PEDAS), { on_hand: 99, reserved: 0 });
    });

    it("a notification for an order we do not know is acknowledged and ignored (so Midtrans stops retrying)", async () => {
      const ghost = { transaction_status: "settlement", status_code: "200", gross_amount: "10000.00", order_id: "KG-GHOST-1" };
      ghost.signature_key = crypto.createHash("sha512").update(`${ghost.order_id}${ghost.status_code}${ghost.gross_amount}${SERVER_KEY}`).digest("hex");
      const res = await fetch(t.mock.webhookUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(ghost) });
      assert.equal(res.status, 200);
      assert.equal((await res.json()).ignored, "unknown_order");
    });

    it("if Midtrans cannot be asked to confirm, the notification gets a 503 so it is retried, then succeeds", async () => {
      const r = await place([product(PEDAS)]);
      t.mock.settle(gw(r.order.code));
      t.mock.behavior.statusFailure = true;
      assert.equal((await t.mock.notify(gw(r.order.code))).status, 503);
      assert.equal(row(r.order.code).status, "pending_payment");
      t.mock.behavior.statusFailure = false;
      const retry = await t.mock.notify(gw(r.order.code));
      assert.equal(retry.status, 200);
      assert.equal(retry.json.result, "paid");
    });

    it("an oversized notification body is refused", async () => {
      const res = await fetch(t.mock.webhookUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ x: "y".repeat(200_000) }) });
      assert.equal(res.status, 413);
    });
  });

  describe("BCA virtual account", () => {
    it("creates a bank_transfer charge for bank bca and shows the virtual account number", async () => {
      const r = await place([bundle("trio", "B")], "bca_va");
      const call = t.mock.chargeCalls()[0];
      assert.equal(call.body.payment_type, "bank_transfer");
      assert.deepEqual(call.body.bank_transfer, { bank: "bca" });
      assert.deepEqual(call.body.custom_expiry, { expiry_duration: 1440, unit: "minute" });
      assert.equal(r.payment.kind, "va");
      assert.equal(r.payment.vaBank, "BCA");
      assert.match(r.payment.vaNumber, /^8\d{14}$/);
      assert.equal(r.payment.amount, r.order.total);
      assert.equal(r.payment.qr, undefined);
    });

    it("BNI and BRI virtual accounts use their own bank code", async () => {
      for (const [method, bank] of [["bni_va", "bni"], ["bri_va", "bri"]]) {
        await place([product(PEDAS)], method);
        assert.equal(t.mock.chargeCalls().at(-1).body.bank_transfer.bank, bank);
      }
    });

    it("a settled virtual account pays the order", async () => {
      const r = await place([bundle("family", "D")], "bca_va");
      t.mock.settle(gw(r.order.code));
      assert.equal((await t.mock.notify(gw(r.order.code))).json.result, "paid");
      assert.equal(row(r.order.code).status, "paid");
      assert.deepEqual(stockOf(t.db, PEDAS), { on_hand: 99, reserved: 0 });
      assert.deepEqual(stockOf(t.db, MANIS), { on_hand: 96, reserved: 0 });
    });
  });

  describe("failure, retry and switching", () => {
    it("a declined payment leaves the order open; the shopper pays again with a new gateway order id", async () => {
      const r = await place([product(PEDAS)]);
      t.mock.deny(gw(r.order.code));
      assert.equal((await t.mock.notify(gw(r.order.code))).json.result, "failed");
      assert.equal(row(r.order.code).status, "pending_payment");
      assert.equal(payments(r.order.code)[0].status, "failed");
      const again = await c.post(`/api/orders/${r.order.code}/pay?t=${r.token}`, { paymentMethod: "bca_va" });
      assert.equal(again.status, 200);
      assert.equal(again.json.payment.kind, "va");
      assert.equal(payments(r.order.code).length, 2);
      assert.equal(t.mock.chargeCalls().at(-1).body.transaction_details.order_id, gw(r.order.code, 2), "Midtrans never accepts an order id twice");
      t.mock.settle(gw(r.order.code, 2));
      await t.mock.notify(gw(r.order.code, 2));
      assert.equal(row(r.order.code).status, "paid");
    });

    it("switching method cancels the first payment at the gateway and locally", async () => {
      const r = await place([product(PEDAS)], "qris");
      const first = gw(r.order.code, 1);
      const sw = await c.post(`/api/orders/${r.order.code}/pay?t=${r.token}`, { paymentMethod: "bca_va" });
      assert.equal(sw.status, 200);
      assert.equal(t.mock.txs.get(first).transaction_status, "cancel");
      assert.deepEqual(payments(r.order.code).map((p) => p.status), ["cancelled", "pending"]);
      assert.equal(row(r.order.code).status, "pending_payment");
    });

    it("a payment started late in the order's life never outlives the order's maximum lifetime", async () => {
      const r = await place([product(PEDAS)], "manual_transfer");
      t.clock.advance(23 * 3_600_000 + 50 * 60_000); // 23h50m later (order lifetime is 24h)
      const again = await c.post(`/api/orders/${r.order.code}/pay?t=${r.token}`, { paymentMethod: "bca_va" });
      assert.equal(again.status, 200);
      const limit = Date.parse(t.db.prepare("SELECT created_at FROM orders WHERE code = ?").get(r.order.code).created_at) + 24 * 3_600_000;
      assert.ok(Date.parse(again.json.payment.expiresAt) <= limit + 1000, "capped at the 24 hour order lifetime");
      t.clock.advance(15 * 60_000);
      assert.equal((await c.post(`/api/orders/${r.order.code}/pay?t=${r.token}`, { paymentMethod: "qris" })).status, 409, "too late to start a new payment");
    });

    it("cannot start a payment for an order that is already paid", async () => {
      const r = await place([product(PEDAS)]);
      t.mock.settle(gw(r.order.code));
      await t.mock.notify(gw(r.order.code));
      const again = await c.post(`/api/orders/${r.order.code}/pay?t=${r.token}`, { paymentMethod: "bca_va" });
      assert.equal(again.status, 409);
      assert.equal(again.json.error.code, "order_not_payable");
    });

    it("if the gateway refuses custom_expiry, the charge is retried once without it", async () => {
      t.mock.behavior.rejectCustomExpiry = true;
      const r = await place([product(PEDAS)], "qris");
      const charges = t.mock.chargeCalls();
      assert.equal(charges.length, 2);
      assert.ok(charges[0].body.custom_expiry);
      assert.equal(charges[1].body.custom_expiry, undefined);
      assert.equal(r.payment.status, "pending");
    });

    it("when the gateway is down the order still exists, the shopper is told, and can retry; stock is not held forever", async () => {
      t.mock.behavior.chargeFailure = "500";
      const r = await c.post("/api/orders", orderBody([product(PEDAS, 2)], { paymentMethod: "qris" }));
      assert.equal(r.status, 201);
      assert.equal(r.json.paymentError.code, "payment_start_failed");
      assert.equal(r.json.payment.status, "failed");
      const code = r.json.order.code;
      assert.equal(row(code).status, "pending_payment");
      assert.deepEqual(stockOf(t.db, PEDAS), { on_hand: 100, reserved: 2 });

      t.mock.behavior.chargeFailure = null;
      const retry = await c.post(`/api/orders/${code}/pay?t=${r.json.token}`, { paymentMethod: "qris" });
      assert.equal(retry.json.payment.status, "pending");

      // a different shopper whose gateway attempt failed and who never came back
      t.mock.behavior.chargeFailure = "500";
      const abandoned = await c.post("/api/orders", orderBody([product(MANIS, 4)], { paymentMethod: "qris" }));
      assert.deepEqual(stockOf(t.db, MANIS), { on_hand: 100, reserved: 4 });
      t.clock.advance(31 * 60_000);
      await t.app.payments.expireDue();
      assert.equal(row(abandoned.json.order.code).status, "cancelled");
      assert.deepEqual(stockOf(t.db, MANIS), { on_hand: 100, reserved: 0 }, "released after the payment window");
    });

    it("the order page notices a settled payment even if the notification never arrived", async () => {
      const r = await place([product(PEDAS)]);
      t.mock.settle(gw(r.order.code)); // no notification sent
      const v = await view(r);
      assert.equal(v.order.status, "paid");
      assert.equal(v.payment.status, "paid");
    });
  });

  describe("expiry", () => {
    it("an expired payment cancels the order and releases the reserved stock (notification path)", async () => {
      const r = await place([bundle("family", "A")]);
      assert.deepEqual(stockOf(t.db, PEDAS), { on_hand: 100, reserved: 4 });
      t.mock.expire(gw(r.order.code));
      const n = await t.mock.notify(gw(r.order.code));
      assert.equal(n.json.result, "expired");
      assert.deepEqual(row(r.order.code), { status: "cancelled", attention: null, stock_state: "released", cancel_reason: "Pembayaran kedaluwarsa" });
      assert.deepEqual(stockOf(t.db, PEDAS), { on_hand: 100, reserved: 0 });
      assert.deepEqual(stockOf(t.db, MANIS), { on_hand: 100, reserved: 0 });
      assert.equal(payments(r.order.code)[0].status, "expired");
    });

    it("the background job expires overdue payments by itself and cancels them at the gateway", async () => {
      const r = await place([product(PEDAS, 2)]);
      await t.app.payments.expireDue();
      assert.equal(row(r.order.code).status, "pending_payment", "not overdue yet");
      t.clock.advance(31 * 60_000);
      const res = await t.app.payments.expireDue();
      assert.equal(res.checked, 1);
      assert.equal(row(r.order.code).status, "cancelled");
      assert.equal(t.mock.txs.get(gw(r.order.code)).transaction_status, "cancel");
      assert.deepEqual(stockOf(t.db, PEDAS), { on_hand: 100, reserved: 0 });
    });

    it("the background job rescues a payment whose notification was lost instead of expiring it", async () => {
      const r = await place([product(PEDAS)]);
      t.mock.settle(gw(r.order.code)); // paid at the bank, notification never arrived
      t.clock.advance(31 * 60_000);
      await t.app.payments.expireDue();
      assert.equal(row(r.order.code).status, "paid");
      assert.deepEqual(stockOf(t.db, PEDAS), { on_hand: 99, reserved: 0 });
    });

    it("money that arrives after the order was cancelled revives the order when the packs are still there", async () => {
      const r = await place([product(PEDAS, 2)]);
      const id = t.db.prepare("SELECT id FROM orders WHERE code = ?").get(r.order.code).id;
      tx(t.db, () => orders.transition(t.db, id, "cancelled", { reason: "uji", now: t.clock.now() })); // cancelled while the gateway payment stayed open
      assert.deepEqual(stockOf(t.db, PEDAS), { on_hand: 100, reserved: 0 });
      t.mock.settle(gw(r.order.code));
      assert.equal((await t.mock.notify(gw(r.order.code))).json.result, "revived");
      assert.deepEqual(row(r.order.code), { status: "paid", attention: null, stock_state: "committed", cancel_reason: null });
      assert.deepEqual(stockOf(t.db, PEDAS), { on_hand: 98, reserved: 0 });
    });

    it("late money with no stock left is flagged for a refund, and nothing is oversold", async () => {
      const r = await place([product(PEDAS, 2)]);
      const id = t.db.prepare("SELECT id FROM orders WHERE code = ?").get(r.order.code).id;
      tx(t.db, () => orders.transition(t.db, id, "cancelled", { reason: "uji", now: t.clock.now() }));
      t.db.prepare("UPDATE stock SET on_hand = 1 WHERE sku = ?").run(PEDAS);
      t.mock.settle(gw(r.order.code));
      assert.equal((await t.mock.notify(gw(r.order.code))).json.result, "needs_refund");
      assert.deepEqual(row(r.order.code), { status: "cancelled", attention: "late_payment_no_stock", stock_state: "released", cancel_reason: "uji" });
      assert.deepEqual(stockOf(t.db, PEDAS), { on_hand: 1, reserved: 0 }, "no partial reservation is left behind");
      assert.equal(payments(r.order.code)[0].status, "paid", "the money is recorded as received");
    });

    it("a second payment for an already-paid order is flagged as a duplicate", async () => {
      const r = await place([product(PEDAS)], "bca_va");
      // the shopper switches to QRIS, but had already sent the transfer to the first virtual account
      await c.post(`/api/orders/${r.order.code}/pay?t=${r.token}`, { paymentMethod: "qris" });
      t.mock.setStatus(gw(r.order.code, 1), "settlement");
      assert.equal((await t.mock.notify(gw(r.order.code, 1))).json.result, "paid");
      t.mock.settle(gw(r.order.code, 2));
      assert.equal((await t.mock.notify(gw(r.order.code, 2))).json.result, "duplicate");
      assert.equal(row(r.order.code).attention, "duplicate_payment");
      assert.deepEqual(stockOf(t.db, PEDAS), { on_hand: 99, reserved: 0 }, "stock deducted once");
    });
  });

  describe("refunds", () => {
    it("a refund reported by the gateway marks the order refunded and puts unshipped packs back", async () => {
      const r = await place([product(PEDAS, 3)]);
      t.mock.settle(gw(r.order.code));
      await t.mock.notify(gw(r.order.code));
      assert.deepEqual(stockOf(t.db, PEDAS), { on_hand: 97, reserved: 0 });
      t.mock.refund(gw(r.order.code));
      assert.equal((await t.mock.notify(gw(r.order.code))).json.result, "refunded");
      assert.equal(row(r.order.code).status, "refunded");
      assert.equal(payments(r.order.code)[0].status, "refunded");
      assert.deepEqual(stockOf(t.db, PEDAS), { on_hand: 100, reserved: 0 });
    });
  });

  it("the gateway server key never appears in any response", async () => {
    const r = await place([bundle("duo", "A")], "bca_va");
    const texts = [JSON.stringify(r), (await c.get("/api/store")).text, (await c.get("/api/catalog")).text, (await view(r)) && JSON.stringify(await view(r))];
    for (const text of texts) assert.ok(!text.includes(SERVER_KEY) && !text.includes(Buffer.from(`${SERVER_KEY}:`).toString("base64")));
  });
});

describe("webhook without a configured gateway", () => {
  it("answers 503 and creates no gateway methods", async () => {
    const t = await boot({ gateway: false });
    try {
      const c = t.client();
      assert.equal((await c.post("/api/webhooks/midtrans", { order_id: "x" })).status, 503);
      const store = (await c.get("/api/store")).json;
      assert.deepEqual(store.paymentMethods.map((m) => m.id), ["manual_transfer"], "only methods that really work are offered");
    } finally {
      await t.close();
    }
  });
});

describe("manual bank transfer", () => {
  let t;
  let c;
  beforeEach(async () => {
    t = await boot({ gateway: false });
    c = t.client();
  });
  afterEach(() => t.close());

  const place = async (items = [product(PEDAS)]) => (await c.post("/api/orders", orderBody(items, { paymentMethod: "manual_transfer" }))).json;
  const upload = (r, buffer, extra = {}) => c.post(`/api/orders/${r.order.code}/proof?t=${r.token}`, { dataBase64: buffer.toString("base64"), ...extra });
  const row = (code) => ({ ...t.db.prepare("SELECT status, stock_state FROM orders WHERE code = ?").get(code) });
  const paymentStatus = (code) => t.db.prepare("SELECT status FROM payments WHERE order_id = (SELECT id FROM orders WHERE code = ?) ORDER BY id DESC").get(code).status;

  it("shows the verified bank account, the exact amount and no gateway data", async () => {
    const r = await place();
    assert.equal(r.payment.kind, "manual");
    assert.deepEqual(r.payment.manual, { bankName: "BCA", accountNumber: "0123456789", accountHolder: "PT CONTOH UJI" });
    assert.equal(r.payment.amount, r.order.total);
    assert.equal(r.order.status, "pending_payment");
  });

  it("accepts a real image, marks the order as awaiting verification, and keeps the stock reserved", async () => {
    const r = await place();
    const u = await upload(r, PNG);
    assert.equal(u.status, 200);
    assert.equal(u.json.order.status, "payment_verification");
    assert.equal(u.json.payment.status, "awaiting_verification");
    assert.equal(u.json.payment.proofs.length, 1);
    assert.deepEqual(stockOf(t.db, PEDAS), { on_hand: 100, reserved: 1 });
    const file = t.db.prepare("SELECT file, mime FROM payment_proofs").get();
    assert.equal(file.mime, "image/png");
    assert.match(file.file, /^KG-\d{6}-[A-Z2-9]{5}-[0-9a-f]{16}\.png$/, "a random server-made name, never the uploaded one");
  });

  it("refuses files that are not what they claim: scripts, executables, fake extensions, oversize, bad base64, tiny", async () => {
    const r = await place();
    const html = Buffer.from("<html><script>alert(1)</script></html>" + " ".repeat(400));
    for (const bad of [html, Buffer.from("MZ" + "x".repeat(500)), Buffer.alloc(10, 1), Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(3 * 1024 * 1024)])]) {
      const u = await upload(r, bad, { filename: "bukti.jpg", contentType: "image/jpeg" });
      assert.equal(u.status, 400);
      assert.equal(u.json.error.code, "invalid_file");
    }
    assert.equal((await c.post(`/api/orders/${r.order.code}/proof?t=${r.token}`, { dataBase64: "!!!not base64!!!" })).status, 400);
    assert.equal((await c.post(`/api/orders/${r.order.code}/proof?t=${r.token}`, { dataBase64: 123 })).status, 400);
    assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM payment_proofs").get().n, 0);
    assert.equal(row(r.order.code).status, "pending_payment");
  });

  it("allows up to five proofs per order, then asks the shopper to use WhatsApp", async () => {
    const r = await place();
    for (let i = 0; i < 5; i += 1) assert.equal((await upload(r, i % 2 ? PNG : JPG)).status, 200);
    const sixth = await upload(r, PNG);
    assert.equal(sixth.status, 409);
    assert.equal(sixth.json.error.code, "too_many_proofs");
  });

  it("only works for orders paid by manual transfer, and only with the right token", async () => {
    const r = await place();
    assert.equal((await c.post(`/api/orders/${r.order.code}/proof?t=nope-nope-nope`, { dataBase64: PNG.toString("base64") })).status, 404);
    const tg = await boot();
    try {
      const gc = tg.client();
      const g = (await gc.post("/api/orders", orderBody([product(PEDAS)], { paymentMethod: "qris" }))).json;
      const u = await gc.post(`/api/orders/${g.order.code}/proof?t=${g.token}`, { dataBase64: PNG.toString("base64") });
      assert.equal(u.status, 409);
      assert.equal(u.json.error.code, "no_manual_payment");
    } finally {
      await tg.close();
    }
  });

  describe("the owner's decision", () => {
    let admin;
    beforeEach(async () => {
      admin = t.client();
      assert.equal((await admin.login()).status, 200);
    });

    it("approving marks the order paid and commits the stock", async () => {
      const r = await place([bundle("duo", "A")]);
      await upload(r, PNG);
      const proof = t.db.prepare("SELECT id FROM payment_proofs").get();
      const a = await admin.post(`/api/admin/proofs/${proof.id}/review`, { verdict: "approved" });
      assert.equal(a.status, 200);
      assert.equal(a.json.order.status, "paid");
      assert.deepEqual(row(r.order.code), { status: "paid", stock_state: "committed" });
      assert.deepEqual(stockOf(t.db, PEDAS), { on_hand: 99, reserved: 0 });
      assert.equal(paymentStatus(r.order.code), "paid");
      assert.equal((await admin.post(`/api/admin/proofs/${proof.id}/review`, { verdict: "approved" })).status, 409, "already decided");
    });

    it("rejecting sends the order back to waiting for payment so the shopper can upload another proof", async () => {
      const r = await place();
      await upload(r, PNG);
      const proof = t.db.prepare("SELECT id FROM payment_proofs").get();
      const a = await admin.post(`/api/admin/proofs/${proof.id}/review`, { verdict: "rejected", note: "Nominal tidak sesuai" });
      assert.equal(a.json.order.status, "pending_payment");
      assert.equal(paymentStatus(r.order.code), "pending");
      assert.equal((await upload(r, JPG)).status, 200);
      assert.equal(row(r.order.code).status, "payment_verification");
      const v = (await c.get(`/api/orders/${r.order.code}?t=${r.token}`)).json;
      assert.ok(v.order.timeline.some((e) => /belum dapat diterima/.test(e.text)));
    });

    it("the proof file is served only to a logged-in admin, as a sandboxed download", async () => {
      const r = await place();
      await upload(r, PNG);
      const proof = t.db.prepare("SELECT id FROM payment_proofs").get();
      assert.equal((await c.get(`/api/admin/proofs/${proof.id}/file`)).status, 401);
      const file = await admin.get(`/api/admin/proofs/${proof.id}/file`);
      assert.equal(file.status, 200);
      assert.equal(file.headers.get("content-type"), "image/png");
      assert.match(file.headers.get("content-security-policy"), /sandbox/);
    });

    it("an order waiting for verification is never auto-expired, but an unpaid one is", async () => {
      const waiting = await place();
      await upload(waiting, PNG);
      const unpaid = await place([product(MANIS)]);
      t.clock.advance(25 * 3_600_000);
      await t.app.payments.expireDue();
      assert.equal(row(waiting.order.code).status, "payment_verification");
      assert.equal(row(unpaid.order.code).status, "cancelled");
      assert.deepEqual(stockOf(t.db, MANIS), { on_hand: 100, reserved: 0 });
      assert.deepEqual(stockOf(t.db, PEDAS), { on_hand: 100, reserved: 1 }, "still held for the order under review");
    });
  });
});

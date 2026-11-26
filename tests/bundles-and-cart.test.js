// Individual purchases, Bundle 2, both Bundle 3 compositions, all four Bundle 5 compositions, invalid selections,
// mixed carts, quantity changes, price calculations, bundle discounts and stock validation.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { boot, TEST_PRICE, product, bundle, PEDAS, MANIS } from "./helpers/harness.js";
import { regularCompositionPrice, bundlePriceFor, savingsOf, compositionProblem } from "../server/lib/pricing.js";

describe("pricing rules (pure functions)", () => {
  const products = { a: { price: 20000 }, b: { price: 22000 }, c: { price: null } };
  it("regular price is the sum of the packs at the individual prices", () => {
    assert.equal(regularCompositionPrice({ items: { a: 2, b: 1 } }, products), 62000);
  });
  it("regular price is unknown (null) when any product has no price: nothing is guessed", () => {
    assert.equal(regularCompositionPrice({ items: { a: 1, c: 1 } }, products), null);
  });
  it("a fixed bundle price wins over a discount", () => {
    assert.equal(bundlePriceFor({ price: 50000, discountType: "percent", discountValue: 50 }, 62000), 50000);
  });
  it("percentage and amount discounts come off the regular price", () => {
    assert.equal(bundlePriceFor({ price: null, discountType: "percent", discountValue: 10 }, 100000), 90000);
    assert.equal(bundlePriceFor({ price: null, discountType: "amount", discountValue: 7500 }, 100000), 92500);
  });
  it("no price and no discount means not priced; a discount that would give zero is also not priced", () => {
    assert.equal(bundlePriceFor({ price: null, discountType: null, discountValue: null }, 100000), null);
    assert.equal(bundlePriceFor({ price: null, discountType: "amount", discountValue: 100000 }, 100000), null);
    assert.equal(bundlePriceFor({ price: null, discountType: "percent", discountValue: 10 }, null), null);
  });
  it("savings are shown only when positive", () => {
    assert.equal(savingsOf(62000, 58000), 4000);
    assert.equal(savingsOf(62000, 62000), 0);
    assert.equal(savingsOf(62000, 70000), 0);
    assert.equal(savingsOf(null, 58000), 0);
  });
  it("a composition must add up to the bundle size and use known products", () => {
    const bundle = { totalPacks: 3 };
    const prods = { a: {}, b: {} };
    assert.equal(compositionProblem(bundle, { id: "A", items: { a: 2, b: 1 } }, prods), null);
    assert.match(compositionProblem(bundle, { id: "A", items: { a: 2, b: 2 } }, prods), /4 pack, seharusnya 3/);
    assert.match(compositionProblem(bundle, { id: "A", items: { a: 2, zz: 1 } }, prods), /tidak ada/);
    assert.match(compositionProblem(bundle, { id: "A", items: { a: 3, b: 0 } }, prods), /tidak valid/);
  });
});

describe("catalogue and bundles over the API", () => {
  let t;
  let c;
  before(async () => {
    t = await boot();
    c = t.client();
  });
  after(() => t.close());

  const quote = async (items, extra = {}) => (await c.post("/api/cart/quote", { items, destination: { province: "Jawa Timur", city: "Surabaya" }, shippingRateId: 1, ...extra })).json;

  it("lists the two products and the three bundles with the approved compositions, and no exact stock numbers", async () => {
    const r = await c.get("/api/catalog");
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.products.map((p) => p.sku), [PEDAS, MANIS]);
    assert.ok(r.json.products.every((p) => p.weightG === 120 && !("onHand" in p) && !("available" in p)));
    const shape = Object.fromEntries(r.json.bundles.map((b) => [b.code, b.compositions.map((x) => x.items.map((i) => `${i.qty}${i.sku === PEDAS ? "P" : "M"}`).join("+"))]));
    assert.deepEqual(shape, {
      duo: ["1P+1M"],
      trio: ["2P+1M", "1P+2M"],
      family: ["4P+1M", "3P+2M", "2P+3M", "1P+4M"],
    });
    for (const b of r.json.bundles) for (const comp of b.compositions) assert.equal(comp.items.reduce((a, i) => a + i.qty, 0), b.totalPacks);
  });

  it("individual purchases: one pack of each product, with the right price and subtotal", async () => {
    for (const [sku, price] of [[PEDAS, TEST_PRICE.pedas], [MANIS, TEST_PRICE.manis]]) {
      const q = await quote([product(sku, 1)]);
      assert.equal(q.lines[0].unitPrice, price);
      assert.equal(q.subtotal, price);
      assert.deepEqual(q.lines[0].packs, { [sku]: 1 });
    }
  });

  it("buying several individual packs multiplies correctly and merges duplicate lines", async () => {
    const q = await quote([product(PEDAS, 2), product(PEDAS, 3), product(MANIS, 4)]);
    assert.equal(q.lines.length, 2);
    assert.equal(q.lines.find((l) => l.ref === PEDAS).qty, 5);
    assert.equal(q.subtotal, 5 * TEST_PRICE.pedas + 4 * TEST_PRICE.manis);
    assert.equal(q.packs, 9);
  });

  it("Bundle 2 is exactly one red and one yellow pack", async () => {
    const q = await quote([bundle("duo", "A")]);
    assert.deepEqual(q.lines[0].packs, { [PEDAS]: 1, [MANIS]: 1 });
    assert.equal(q.packs, 2);
    assert.equal(q.lines[0].regularUnitPrice, 42000);
    assert.equal(q.lines[0].unitPrice, 38000);
    assert.equal(q.bundleSavings, 4000);
    assert.equal(q.subtotal, 38000);
  });

  it("Bundle 3 offers exactly two compositions: 2 red + 1 yellow, and 1 red + 2 yellow", async () => {
    const a = await quote([bundle("trio", "A")]);
    const b = await quote([bundle("trio", "B")]);
    assert.deepEqual(a.lines[0].packs, { [PEDAS]: 2, [MANIS]: 1 });
    assert.deepEqual(b.lines[0].packs, { [PEDAS]: 1, [MANIS]: 2 });
    assert.equal(a.packs, 3);
    assert.equal(b.packs, 3);
    assert.equal(a.bundleSavings, 4000); // regular 62,000, bundle 58,000
    assert.equal(b.bundleSavings, 6000); // regular 64,000, bundle 58,000
  });

  it("Bundle 5 offers the four approved mixed compositions, each totalling 5 packs", async () => {
    const expected = { A: [4, 1], B: [3, 2], C: [2, 3], D: [1, 4] };
    for (const [comp, [p, m]] of Object.entries(expected)) {
      const q = await quote([bundle("family", comp)]);
      assert.deepEqual(q.lines[0].packs, { [PEDAS]: p, [MANIS]: m }, `composition ${comp}`);
      assert.equal(q.packs, 5);
      const regular = p * TEST_PRICE.pedas + m * TEST_PRICE.manis;
      assert.equal(q.lines[0].regularUnitPrice, regular);
      assert.equal(q.lines[0].unitPrice, Math.round(regular * 0.9), "10% discount configured on the bundle");
      assert.equal(q.bundleSavings, regular - Math.round(regular * 0.9));
    }
  });

  it("invalid bundle selections are refused: unknown composition, unknown bundle, all-one-flavour, wrong size", async () => {
    for (const items of [[bundle("family", "Z")], [bundle("duo", "B")], [bundle("trio", "C")], [bundle("nope", "A")], [{ type: "bundle", bundle: "family" }]]) {
      const q = await quote(items);
      assert.equal(q.canCheckout, false, JSON.stringify(items));
      assert.ok(q.issues.some((i) => i.severity === "error"), JSON.stringify(items));
    }
    // A client cannot invent its own composition: extra fields are ignored and the server's rules decide.
    const sneaky = await quote([{ type: "bundle", bundle: "trio", comp: "A", qty: 1, items: { [PEDAS]: 3 }, packs: { [PEDAS]: 3 }, unitPrice: 1 }]);
    assert.deepEqual(sneaky.lines[0].packs, { [PEDAS]: 2, [MANIS]: 1 });
    assert.equal(sneaky.lines[0].unitPrice, 58000);
  });

  it("a composition the owner disabled can no longer be selected", async () => {
    t.db.prepare("UPDATE bundle_compositions SET enabled = 0 WHERE bundle_code = 'family' AND comp_id = 'C'").run();
    const q = await quote([bundle("family", "C")]);
    assert.ok(q.issues.some((i) => i.code === "invalid_composition"));
    const cat = (await c.get("/api/catalog")).json;
    assert.deepEqual(cat.bundles.find((b) => b.code === "family").compositions.map((x) => x.id), ["A", "B", "D"]);
    t.db.prepare("UPDATE bundle_compositions SET enabled = 1 WHERE bundle_code = 'family'").run();
  });

  it("the cart from the brief: 1 Pedas + Bundle 3 (2P+1M) + Bundle 2 (1P+1M) adds up correctly", async () => {
    const q = await quote([product(PEDAS, 1), bundle("trio", "A"), bundle("duo", "A")]);
    assert.equal(q.lines.length, 3);
    assert.equal(q.packs, 1 + 3 + 2);
    assert.deepEqual(q.needs ?? undefined, undefined, "the stock map is internal and not exposed by the quote API");
    assert.equal(q.subtotal, TEST_PRICE.pedas + 58000 + 38000);
    assert.equal(q.bundleSavings, 4000 + 4000);
    // shipping Reguler: 15,000 for the first 2 packs + 3,000 for each of the 4 extra packs
    assert.equal(q.shipping.fee, 15000 + 4 * 3000);
    assert.equal(q.total, q.subtotal + q.shipping.fee);
  });

  it("quantity changes recalculate everything; invalid quantities are refused", async () => {
    const one = await quote([bundle("duo", "A", 1)]);
    const three = await quote([bundle("duo", "A", 3)]);
    assert.equal(three.subtotal, one.subtotal * 3);
    assert.equal(three.bundleSavings, one.bundleSavings * 3);
    assert.equal(three.packs, 6);
    for (const qty of [0, -1, 1.5, "x", 100]) {
      const q = await quote([{ type: "product", sku: PEDAS, qty }]);
      assert.equal(q.canCheckout, false, `qty ${qty}`);
    }
  });

  it("stock is validated per product variant, using the packs inside bundles too", async () => {
    t.db.prepare("UPDATE stock SET on_hand = 5, reserved = 0 WHERE sku = ?").run(PEDAS);
    t.db.prepare("UPDATE stock SET on_hand = 100, reserved = 0 WHERE sku = ?").run(MANIS);
    // 2 x Bundle 5 (4P+1M) needs 8 Pedas, only 5 exist
    let q = await quote([bundle("family", "A", 2)]);
    const issue = q.issues.find((i) => i.code === "insufficient_stock");
    assert.ok(issue);
    assert.equal(issue.sku, PEDAS);
    assert.equal(issue.available, 5);
    assert.equal(q.canCheckout, false);
    // 1 x Bundle 5 (4P+1M) is fine; an extra single Pedas tips it over (5 needed + 1 = 5? 4 + 1 = 5 ok, +1 more = 6)
    q = await quote([bundle("family", "A", 1), product(PEDAS, 1)]);
    assert.equal(q.issues.some((i) => i.code === "insufficient_stock"), false);
    q = await quote([bundle("family", "A", 1), product(PEDAS, 2)]);
    assert.ok(q.issues.some((i) => i.code === "insufficient_stock"));
    // the public catalogue reports a bundle's availability from the scarcest product
    const cat = (await c.get("/api/catalog")).json;
    assert.equal(cat.bundles.find((b) => b.code === "family").compositions.find((x) => x.id === "A").maxQty, 1);
    t.db.prepare("UPDATE stock SET on_hand = 100").run();
  });

  it("a product or bundle with no price cannot be bought, and no price is invented", async () => {
    t.db.prepare("UPDATE products SET price = NULL WHERE sku = ?").run(MANIS);
    let q = await quote([product(MANIS, 1)]);
    assert.ok(q.issues.some((i) => i.code === "not_priced"));
    assert.equal(q.subtotal, null);
    assert.equal(q.total, null);
    assert.equal(q.canCheckout, false);
    q = await quote([bundle("duo", "A")]); // fixed bundle price exists, so it is still sold, but without a "regular price"
    assert.equal(q.lines[0].unitPrice, 38000);
    assert.equal(q.lines[0].regularUnitPrice, null);
    assert.equal(q.bundleSavings, 0);
    t.db.prepare("UPDATE bundles SET price = NULL WHERE code = 'duo'").run();
    q = await quote([bundle("duo", "A")]);
    assert.ok(q.issues.some((i) => i.code === "not_priced"));
    t.db.prepare("UPDATE products SET price = ? WHERE sku = ?").run(TEST_PRICE.manis, MANIS);
    t.db.prepare("UPDATE bundles SET price = 38000 WHERE code = 'duo'").run();
  });

  it("max packs per order and max per product are enforced", async () => {
    t.db.prepare("UPDATE stock SET on_hand = 500").run();
    const many = await quote([bundle("family", "B", 13)]); // 65 packs > 60
    assert.ok(many.issues.some((i) => i.code === "max_packs_exceeded"));
    t.db.prepare("UPDATE products SET max_per_order = 3 WHERE sku = ?").run(PEDAS);
    const q = await quote([product(PEDAS, 4)]);
    assert.ok(q.issues.some((i) => i.code === "max_per_order"));
    t.db.prepare("UPDATE products SET max_per_order = 50 WHERE sku = ?").run(PEDAS);
    t.db.prepare("UPDATE stock SET on_hand = 100").run();
  });
});

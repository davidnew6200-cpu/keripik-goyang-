// The admin dashboard API: sign-in security, roles, order operations, catalogue/stock/shipping/promotions,
// the go-live gate, users and the audit trail.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { boot, raw, orderBody, product, bundle, stockOf, ADMIN, PEDAS, MANIS } from "./helpers/harness.js";
import { createAdmin, passwordProblem, verifyPassword } from "../server/lib/auth.js";
import { getSettings } from "../server/lib/settings.js";

const STAFF = { username: "staff.test", password: "Staff-passw0rd!Long" };
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(400, 7)]);
const WRONG = "Salah-passw0rd!x";

/** Boots the shop and signs the owner in. */
async function setup(options) {
  const t = await boot(options);
  const owner = t.client();
  assert.equal((await owner.login()).status, 200);
  return { t, owner };
}

describe("signing in and out", () => {
  let t;
  let owner;
  beforeEach(async () => ({ t, owner } = await setup()));
  afterEach(() => t.close());

  const staffClient = async () => {
    await createAdmin(t.db, { username: STAFF.username, password: STAFF.password, role: "staff" }, t.clock.now());
    const c = t.client();
    assert.equal((await c.login(STAFF.username, STAFF.password)).status, 200);
    return c;
  };
  const place = async (items = [product(PEDAS)]) => (await t.client().post("/api/orders", orderBody(items))).json;

  it("every admin route (found by inspecting the router, so a new one cannot be forgotten) refuses a visitor without a session", async () => {
    const routes = t.app.router.routes.filter((r) => r.pattern.startsWith("/api/admin/") && r.pattern !== "/api/admin/login");
    assert.ok(routes.length >= 30, `found ${routes.length} admin routes`);
    const anon = t.client();
    for (const r of routes) {
      const res = await anon.request(r.method, r.pattern.replace(/:\w+/g, "1"), ["GET", "DELETE"].includes(r.method) ? undefined : {});
      assert.equal(res.status, 401, `${r.method} ${r.pattern}`);
    }
    const forged = t.client();
    forged.cookies.set("kg_admin", "A".repeat(43));
    assert.equal((await forged.get("/api/admin/me")).status, 401);
  });

  it("a wrong password and an unknown user get exactly the same answer", async () => {
    const c = t.client();
    const wrong = await c.login(ADMIN.username, WRONG);
    const unknown = await c.login("nobody.here", WRONG);
    assert.equal(wrong.status, 401);
    assert.deepEqual(wrong.json, unknown.json);
    for (const body of [{}, { username: 5, password: 5 }, { username: ADMIN.username }, { username: ADMIN.username, password: ["x"] }, { username: null, password: null }]) {
      assert.equal((await c.post("/api/admin/login", body)).status, 401, JSON.stringify(body));
    }
    assert.equal((await c.post("/api/admin/login", "not json")).status, 400);
  });

  it("signing in sets an HttpOnly, SameSite=Strict cookie and stores only a hash of the session token", async () => {
    const c = t.client();
    const r = await c.login();
    assert.equal(r.status, 200);
    const setCookie = r.headers.get("set-cookie");
    for (const part of ["kg_admin=", "HttpOnly", "SameSite=Strict", "Path=/", "Max-Age=86400"]) assert.ok(setCookie.includes(part), part);
    assert.ok(!/;\s*Secure/.test(setCookie), "Secure is added in production only (development runs on http)");
    assert.deepEqual(Object.keys(r.json).sort(), ["csrf", "user"]);
    assert.deepEqual(r.json.user, { id: 1, username: ADMIN.username, role: "owner" });
    const token = c.cookies.get("kg_admin");
    assert.ok(token.length >= 40);
    const rows = t.db.prepare("SELECT token_hash FROM admin_sessions").all();
    assert.ok(rows.every((row) => /^[0-9a-f]{64}$/.test(row.token_hash) && row.token_hash !== token));
    assert.ok(!JSON.stringify(rows).includes(token), "a database leak would not give anyone a usable session");
  });

  it("passwords are stored as salted scrypt hashes", async () => {
    await createAdmin(t.db, { username: "second.owner", password: ADMIN.password, role: "owner" });
    const hashes = t.db.prepare("SELECT password_hash FROM admin_users ORDER BY id").all().map((r) => r.password_hash);
    assert.equal(hashes.length, 2);
    for (const h of hashes) {
      assert.match(h, /^scrypt\$16384\$8\$1\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/);
      assert.ok(!h.includes(ADMIN.password));
    }
    assert.notEqual(hashes[0], hashes[1], "the same password gives a different hash for every user");
    assert.equal(await verifyPassword(ADMIN.password, hashes[0]), true);
    assert.equal(await verifyPassword(WRONG, hashes[0]), false);
    assert.equal(await verifyPassword("x", "garbage"), false);
  });

  it("changes need the CSRF token and a JSON content type; reading needs neither", async () => {
    const o = await place();
    const id = t.db.prepare("SELECT id FROM orders WHERE code = ?").get(o.order.code).id;
    const noToken = t.client();
    noToken.cookies = new Map(owner.cookies); // the same session, but the page's token is not sent
    const url = `/api/admin/orders/${id}/note`;
    assert.equal((await noToken.get("/api/admin/me")).status, 200, "GET needs no token");
    assert.equal((await noToken.post(url, { note: "x" })).status, 403, "missing token");
    noToken.csrf = "salah-salah-salah-salah-salah";
    assert.equal((await noToken.post(url, { note: "x" })).status, 403, "wrong token");
    noToken.csrf = owner.csrf.slice(0, -1) + (owner.csrf.endsWith("A") ? "B" : "A");
    assert.equal((await noToken.post(url, { note: "x" })).status, 403, "almost right is still wrong");
    const other = t.client();
    await other.login();
    noToken.csrf = other.csrf;
    assert.equal((await noToken.post(url, { note: "x" })).status, 403, "the token of another session does not work");
    assert.equal((await owner.post(url, { note: "ok" })).status, 200, "the right token works");
    const form = await owner.post(url, "note=x", { "Content-Type": "application/x-www-form-urlencoded" });
    assert.equal(form.status, 400);
    assert.equal(form.json.error.code, "content_type");
    assert.equal((await owner.post(url, '{"note":"x"}', { "Content-Type": "text/plain" })).status, 400, "a plain-text 'JSON' body is what a cross-site form can send");
  });

  it("five wrong passwords lock the account for 15 minutes, even against the right password; a success resets the count", async () => {
    const c = t.client();
    t.app.limiter.clear();
    for (let i = 0; i < 5; i += 1) assert.equal((await c.login(ADMIN.username, WRONG)).status, 401);
    const locked = await c.login();
    assert.equal(locked.status, 429);
    assert.equal(locked.json.error.code, "account_locked");
    t.clock.advance(14 * 60_000);
    assert.equal((await c.login()).status, 429, "still locked after 14 minutes");
    t.clock.advance(2 * 60_000);
    assert.equal((await c.login()).status, 200, "unlocked after 15 minutes");
    t.app.limiter.clear();
    for (let i = 0; i < 4; i += 1) await c.login(ADMIN.username, WRONG);
    assert.equal((await c.login()).status, 200);
    for (let i = 0; i < 4; i += 1) await c.login(ADMIN.username, WRONG);
    assert.equal((await c.login()).status, 200, "4 failures, a success, 4 more failures: never locked");
  });

  it("sessions end after 8 idle hours or 24 hours in total", async () => {
    const idle = t.client();
    await idle.login();
    t.clock.advance(7 * 3_600_000);
    assert.equal((await idle.get("/api/admin/me")).status, 200);
    t.clock.advance(7 * 3_600_000);
    assert.equal((await idle.get("/api/admin/me")).status, 200, "activity keeps a session alive");
    t.clock.advance(8 * 3_600_000 + 60_000);
    assert.equal((await idle.get("/api/admin/me")).status, 401, "idle for more than 8 hours");

    const busy = t.client();
    await busy.login();
    for (let i = 0; i < 3; i += 1) {
      t.clock.advance(7 * 3_600_000);
      assert.equal((await busy.get("/api/admin/me")).status, 200);
    }
    t.clock.advance(4 * 3_600_000); // 25 hours after sign-in, but only 4 hours idle
    assert.equal((await busy.get("/api/admin/me")).status, 401, "24 hours is the limit even for an active session");
  });

  it("signing out ends the session on the server, not just in the browser", async () => {
    const c = t.client();
    await c.login();
    const token = c.cookies.get("kg_admin");
    const out = await c.post("/api/admin/logout");
    assert.equal(out.status, 200);
    assert.match(out.headers.get("set-cookie"), /Max-Age=0/);
    assert.equal((await raw(t.base, { path: "/api/admin/me", headers: { Cookie: `kg_admin=${token}` } })).status, 401, "the old cookie is worthless");
  });

  it("changing the password needs the current one, enforces the policy, and ends every session", async () => {
    const a = t.client();
    await a.login();
    const b = t.client();
    await b.login();
    const next = "Baru-passw0rd!Panjang";
    assert.equal((await a.post("/api/admin/password", { current: WRONG, next })).json.error.code, "wrong_password");
    assert.equal((await a.post("/api/admin/password", { current: ADMIN.password, next: "pendek1" })).json.error.code, "weak_password");
    assert.equal((await a.post("/api/admin/password", { current: ADMIN.password, next: `${ADMIN.username}-12345` })).status, 400, "may not contain the user name");
    const ok = await a.post("/api/admin/password", { current: ADMIN.password, next });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.relogin, true);
    for (const session of [a, b, owner]) assert.equal((await session.get("/api/admin/me")).status, 401, "every session is ended");
    assert.equal((await t.client().login(ADMIN.username, ADMIN.password)).status, 401);
    assert.equal((await t.client().login(ADMIN.username, next)).status, 200);
  });

  it("the current password cannot be guessed through the change-password form", async () => {
    const statuses = [];
    for (let i = 0; i < 8; i += 1) statuses.push((await owner.post("/api/admin/password", { current: WRONG, next: "Baru-passw0rd!Panjang" })).status);
    assert.deepEqual(statuses.slice(0, 6), [400, 400, 400, 400, 400, 400]);
    assert.deepEqual(statuses.slice(6), [429, 429]);
  });

  it("a disabled account cannot sign in and loses its sessions at once", async () => {
    const staff = await staffClient();
    const staffId = t.db.prepare("SELECT id FROM admin_users WHERE username = ?").get(STAFF.username).id;
    assert.equal((await owner.post(`/api/admin/users/${staffId}/disable`, { disabled: true })).status, 200);
    assert.equal((await staff.get("/api/admin/me")).status, 401);
    assert.equal((await t.client().login(STAFF.username, STAFF.password)).status, 401);
    await owner.post(`/api/admin/users/${staffId}/disable`, { disabled: false });
    assert.equal((await t.client().login(STAFF.username, STAFF.password)).status, 200);
  });

  it("the password policy rejects short, common, repetitive and guessable passwords", () => {
    const cases = [
      ["short1!", /minimal 10/], ["a".repeat(129) + "1", /maksimal 128/], ["aaaaaaaaaaaa", /mudah ditebak/], ["Keripikgoyang", /terlalu umum/], ["1234567890", /terlalu umum/],
      ["abcdefghijkl", /kombinasi/], ["1234567891234", /kombinasi/], ["owner.test-123", /nama pengguna/],
    ];
    for (const [password, expected] of cases) assert.match(passwordProblem(password, "owner.test"), expected, password.slice(0, 20));
    assert.equal(passwordProblem(undefined), "Kata sandi tidak valid.");
    assert.equal(passwordProblem("Kripik-Goyang-2026!", "owner.test"), null);
    assert.equal(passwordProblem("satu dua tiga empat 5", "owner.test"), null, "a passphrase is fine");
  });
});

describe("roles: staff run orders, only the owner changes prices, stock and settings", () => {
  let t;
  let owner;
  let staff;
  beforeEach(async () => {
    ({ t, owner } = await setup());
    await createAdmin(t.db, { username: STAFF.username, password: STAFF.password, role: "staff" }, t.clock.now());
    staff = t.client();
    assert.equal((await staff.login(STAFF.username, STAFF.password)).status, 200);
  });
  afterEach(() => t.close());

  const place = async (items = [product(PEDAS)], extra = {}) => (await t.client().post("/api/orders", orderBody(items, extra))).json;
  const idOf = (code) => t.db.prepare("SELECT id FROM orders WHERE code = ?").get(code).id;
  const gw = (code) => `${code}-1`;
  const pay = async (o) => {
    t.mock.settle(gw(o.order.code));
    assert.equal((await t.mock.notify(gw(o.order.code))).json.result, "paid");
  };

  it("staff are refused every owner-only action and nothing changes", async () => {
    const o = await place();
    const id = idOf(o.order.code);
    const attempts = [
      ["PUT", "/api/admin/products/pedas-nampol", { price: 99000 }],
      ["POST", "/api/admin/products/pedas-nampol/stock", { onHand: 5 }],
      ["PUT", "/api/admin/bundles/duo", { price: 1000 }],
      ["PUT", "/api/admin/bundles/duo/compositions/A", { enabled: false }],
      ["POST", "/api/admin/shipping-rates", { courier: "X", service: "Y", province: "*", baseFee: 1 }],
      ["PUT", "/api/admin/shipping-rates/1", { courier: "X", service: "Y", province: "*", baseFee: 1 }],
      ["DELETE", "/api/admin/shipping-rates/1"],
      ["POST", "/api/admin/discounts", { code: "HACK", type: "percent", value: 90 }],
      ["PUT", "/api/admin/discounts/HACK", { type: "percent", value: 90 }],
      ["DELETE", "/api/admin/discounts/HACK"],
      ["PUT", "/api/admin/settings", { store_name: "Dibajak" }],
      ["GET", "/api/admin/users"],
      ["POST", "/api/admin/users", { username: "evil.user", password: "Evil-passw0rd!Long", role: "owner" }],
      ["POST", "/api/admin/users/1/disable", { disabled: true }],
      ["GET", "/api/admin/audit"],
      ["POST", `/api/admin/orders/${id}/anonymize`, {}],
    ];
    for (const [method, p, body] of attempts) assert.equal((await staff.request(method, p, body)).status, 403, `${method} ${p}`);
    assert.equal(t.db.prepare("SELECT price FROM products WHERE sku = ?").get(PEDAS).price, 20_000);
    assert.equal(stockOf(t.db, PEDAS).on_hand, 100);
    assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM admin_users").get().n, 2);
    assert.equal(getSettings(t.db).store_name, "Keripik Goyang");
    assert.equal(t.db.prepare("SELECT enabled FROM bundle_compositions WHERE bundle_code = 'duo'").get().enabled, 1);
    assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM shipping_rates").get().n, 2);
  });

  it("staff can read the dashboard and move an order from paid to delivered with a tracking number", async () => {
    for (const p of ["/api/admin/summary", "/api/admin/orders", "/api/admin/catalog", "/api/admin/shipping-rates", "/api/admin/discounts", "/api/admin/settings", "/api/admin/readiness"]) assert.equal((await staff.get(p)).status, 200, p);
    const o = await place();
    await pay(o);
    const id = idOf(o.order.code);
    const step = (to) => staff.post(`/api/admin/orders/${id}/status`, { to });
    assert.equal((await step("processing")).status, 200);
    assert.equal((await step("ready_to_ship")).status, 200);
    assert.equal((await staff.post(`/api/admin/orders/${id}/tracking`, { courier: "JNE", number: "CGK0012345678" })).status, 200);
    assert.equal((await step("shipped")).status, 200);
    assert.equal((await staff.post(`/api/admin/orders/${id}/note`, { note: "Dititipkan ke satpam" })).status, 200);
    const done = await step("delivered");
    assert.equal(done.json.order.status, "delivered");
    const customer = (await t.client().get(`/api/orders/${o.order.code}?t=${o.token}`)).json.order;
    assert.deepEqual(customer.tracking, { courier: "JNE", number: "CGK0012345678" });
    assert.equal(customer.statusLabel, "Selesai");
    assert.deepEqual(customer.timeline.map((e) => e.text), ["Pesanan dibuat", "Pembayaran diterima", "Pesanan sedang diproses", "Pesanan siap dikirim", "Pesanan dikirim", "Pesanan selesai"]);
  });

  it("staff may cancel an unpaid order but not a paid one, and never refund", async () => {
    const unpaid = await place([product(MANIS, 3)]);
    const cancel = await staff.post(`/api/admin/orders/${idOf(unpaid.order.code)}/status`, { to: "cancelled", note: "Pembeli minta batal" });
    assert.equal(cancel.status, 200);
    assert.equal(t.mock.txs.get(gw(unpaid.order.code)).transaction_status, "cancel", "the open gateway payment is cancelled too");
    assert.deepEqual(stockOf(t.db, MANIS), { on_hand: 100, reserved: 0 });
    const paid = await place([product(PEDAS)]);
    await pay(paid);
    for (const to of ["cancelled", "refunded"]) assert.equal((await staff.post(`/api/admin/orders/${idOf(paid.order.code)}/status`, { to })).status, 403, to);
    assert.equal((await owner.post(`/api/admin/orders/${idOf(paid.order.code)}/status`, { to: "refunded" })).status, 200, "the owner can");
  });
});

describe("orders in the dashboard", () => {
  let t;
  let owner;
  let o1;
  let o2;
  let o3;
  const gw = (code, n = 1) => `${code}-${n}`;
  const place = async (items, extra = {}) => {
    const r = await t.client().post("/api/orders", orderBody(items, extra));
    assert.equal(r.status, 201, JSON.stringify(r.json));
    return r.json;
  };
  const idOf = (o) => t.db.prepare("SELECT id FROM orders WHERE code = ?").get(o.order.code).id;
  const pay = async (o) => {
    t.mock.settle(gw(o.order.code));
    assert.equal((await t.mock.notify(gw(o.order.code))).json.result, "paid");
  };
  const status = (o, to, extra = {}, who = owner) => who.post(`/api/admin/orders/${idOf(o)}/status`, { to, ...extra });
  const detail = async (o) => (await owner.get(`/api/admin/orders/${idOf(o)}`)).json;

  beforeEach(async () => {
    ({ t, owner } = await setup());
    o1 = await place([bundle("trio", "A")]);
    o2 = await place([product(PEDAS, 2)], { customer: { name: "Siti Aminah", phone: "0857 1111 2222", email: "siti@contoh.test" } });
    await pay(o2);
    o3 = await place([product(MANIS)], { customer: { name: "Agus Wijaya", phone: "0899 8888 7777", email: "agus@contoh.test" } });
  });
  afterEach(() => t.close());

  it("lists orders newest first with their items and bundle compositions", async () => {
    const list = (await owner.get("/api/admin/orders")).json;
    assert.equal(list.total, 3);
    assert.equal(list.pageSize, 25);
    assert.deepEqual(list.rows.map((r) => r.code), [o3.order.code, o2.order.code, o1.order.code]);
    assert.match(list.rows[2].items, /^1x Bundle 3 · Trio \(2 Pedas Nampol \+ 1 Manis Ngegas\)$/);
    assert.match(list.rows[1].items, /^2x Pedas Nampol$/);
    assert.equal(list.rows[2].status_label, "Menunggu Pembayaran");
    assert.equal(list.rows[1].status_label, "Dibayar");
    assert.equal(list.rows[1].total, o2.order.total);
  });

  it("searches by customer name, order code and phone number in any format", async () => {
    const find = async (q) => (await owner.get(`/api/admin/orders?q=${encodeURIComponent(q)}`)).json.rows.map((r) => r.code);
    assert.deepEqual(await find("siti"), [o2.order.code], "name, any case");
    assert.deepEqual(await find("Aminah"), [o2.order.code]);
    assert.deepEqual(await find(o1.order.code.slice(-5).toLowerCase()), [o1.order.code], "part of the order code");
    assert.deepEqual(await find("0857 1111 2222"), [o2.order.code], "phone as typed locally");
    assert.deepEqual(await find("0857-1111"), [o2.order.code]);
    assert.deepEqual(await find("+62 857 1111"), [o2.order.code], "phone with country code");
    assert.deepEqual(await find("6289988"), [o3.order.code]);
    assert.deepEqual(await find("0812"), [o1.order.code]);
    assert.deepEqual(await find("tidak ada"), []);
  });

  it("treats search text as plain text: wildcards and SQL do nothing special", async () => {
    for (const q of ["%", "_", "' OR 1=1 --", "\\", "%' ; DROP TABLE orders; --"]) {
      const r = await owner.get(`/api/admin/orders?q=${encodeURIComponent(q)}`);
      assert.equal(r.status, 200, q);
      assert.equal(r.json.total, 0, q);
    }
    assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM orders").get().n, 3);
  });

  it("filters by status, by needs-attention and by date, and pages the results", async () => {
    const byStatus = async (s) => (await owner.get(`/api/admin/orders?status=${s}`)).json.rows.map((r) => r.code);
    assert.deepEqual(await byStatus("paid"), [o2.order.code]);
    assert.equal((await byStatus("pending_payment")).length, 2);
    assert.deepEqual(await byStatus("shipped"), []);
    assert.deepEqual(await byStatus("not_a_status"), []);
    const today = new Date().toISOString().slice(0, 10);
    assert.equal((await owner.get(`/api/admin/orders?from=${today}&to=${today}`)).json.total, 3, "today, whole day");
    assert.equal((await owner.get("/api/admin/orders?from=2999-01-01")).json.total, 0);
    assert.equal((await owner.get("/api/admin/orders?to=2000-01-01")).json.total, 0);
    assert.equal((await owner.get("/api/admin/orders?from=bukan-tanggal")).status, 400);
    assert.equal((await owner.get("/api/admin/orders?attention=1")).json.total, 0);

    for (let i = 0; i < 24; i += 1) {
      if (i % 8 === 0) t.app.limiter.clear();
      await place([product(PEDAS)]);
    }
    const page1 = (await owner.get("/api/admin/orders")).json;
    const page2 = (await owner.get("/api/admin/orders?page=2")).json;
    assert.equal(page1.total, 27);
    assert.equal(page1.rows.length, 25);
    assert.equal(page2.rows.length, 2);
    assert.equal(new Set([...page1.rows, ...page2.rows].map((r) => r.id)).size, 27, "no order twice, none missing");
    assert.equal((await owner.get("/api/admin/orders?page=-3")).json.page, 1);
    assert.equal((await owner.get("/api/admin/orders?page=abc")).json.page, 1);
  });

  it("shows everything about one order: customer, address, items with packs, payments, events, and a WhatsApp link", async () => {
    const d = await detail(o1);
    assert.equal(d.order.public_token, undefined, "the customer's private link token is never shown to staff");
    assert.equal(d.order.customer_name, "Budi Santoso");
    assert.equal(d.order.customer_phone, "6281234567890");
    assert.equal(d.order.customer_email, "budi@contoh.test");
    for (const [field, value] of [["address_line", "Jl. Mawar No. 5 RT 02 RW 03"], ["province", "Jawa Timur"], ["city", "Kota Surabaya"], ["district", "Gubeng"], ["village", "Airlangga"], ["postal_code", "60286"]]) assert.equal(d.order[field], value, field);
    assert.equal(d.order.status_label, "Menunggu Pembayaran");
    assert.deepEqual(d.order.next, ["payment_verification", "paid", "cancelled"]);
    assert.equal(d.items.length, 1);
    assert.deepEqual(d.items[0].packs, { [PEDAS]: 2, [MANIS]: 1 });
    assert.equal(d.items[0].label, "Bundle 3 · Trio");
    assert.equal(d.items[0].detail, "2 Pedas Nampol + 1 Manis Ngegas");
    assert.equal(d.items[0].line_total, 58_000);
    assert.equal(d.order.bundle_savings, 4_000, "regular 2 x 20,000 + 22,000 = 62,000, bundle price 58,000");
    assert.equal(d.payments[0].method, "qris");
    assert.equal(d.payments[0].status, "pending");
    assert.equal(d.payments[0].amount, o1.order.total);
    assert.ok(d.events.some((e) => e.type === "created" && e.actor === "customer"));
    assert.match(d.customerWhatsApp, /^https:\/\/wa\.me\/6281234567890\?text=/);
    assert.ok(!JSON.stringify(d.payments).includes("qr_url"), "no gateway internals");
    assert.equal((await owner.get("/api/admin/orders/999999")).status, 404);
    assert.equal((await owner.get("/api/admin/orders/abc")).status, 404);
  });

  it("moves an order only along the allowed path; 'paid' can never be set by hand", async () => {
    assert.equal((await status(o1, "paid")).json.error.code, "use_payment_flow");
    assert.equal((await status(o1, "shipped")).json.error.code, "invalid_transition");
    assert.equal((await status(o1, "processing")).status, 409, "an unpaid order cannot be processed");
    assert.equal((await status(o1, "delivered")).status, 409);
    assert.equal((await status(o1, "no_such_status")).status, 400);
    assert.equal((await owner.post(`/api/admin/orders/${idOf(o1)}/status`, {})).status, 400);
    for (const to of ["processing", "ready_to_ship", "shipped", "delivered"]) assert.equal((await status(o2, to)).status, 200, to);
    assert.equal((await status(o2, "processing")).status, 409, "no going back");
    assert.equal((await status(o2, "cancelled")).status, 409, "a delivered order cannot be cancelled");
    assert.equal((await status(o2, "refunded")).status, 200, "but it can be refunded");
    assert.equal((await status(o2, "delivered")).status, 409, "refunded is final");
    const d = await detail(o2);
    assert.deepEqual(d.events.map((e) => e.type), ["created", "status:paid", "status:processing", "status:ready_to_ship", "status:shipped", "status:delivered", "status:refunded"]);
    assert.ok(d.events.filter((e) => e.type.startsWith("status:") && e.type !== "status:paid").every((e) => e.actor === "owner.test"), "the admin who did it is recorded");
  });

  it("cancelling an unpaid order cancels the gateway payment, frees the stock and shows the reason to the customer", async () => {
    assert.deepEqual(stockOf(t.db, MANIS), { on_hand: 100, reserved: 2 }, "1 from the trio + 1 from the single pack");
    const r = await status(o1, "cancelled", { note: "Stok rusak" });
    assert.equal(r.status, 200);
    assert.equal(r.json.order.status, "cancelled");
    assert.equal(t.mock.txs.get(gw(o1.order.code)).transaction_status, "cancel");
    assert.deepEqual(stockOf(t.db, PEDAS), { on_hand: 98, reserved: 0 }, "the 2 paid packs are sold; the trio's reservation is released");
    assert.deepEqual(stockOf(t.db, MANIS), { on_hand: 100, reserved: 1 });
    const view = (await t.client().get(`/api/orders/${o1.order.code}?t=${o1.token}`)).json.order;
    assert.equal(view.status, "cancelled");
    assert.equal(view.cancelReason, "Stok rusak");
    assert.equal((await status(o1, "cancelled")).status, 409, "cancelling twice");
  });

  it("cancelling or refunding a PAID order puts packs back only when the goods are still here (or when the owner says so)", async () => {
    const onHand = () => stockOf(t.db, PEDAS).on_hand;
    assert.equal(onHand(), 98);
    assert.equal((await status(o2, "cancelled", { note: "Salah alamat" })).status, 200);
    assert.equal(onHand(), 100, "paid, not shipped: packs go back by default");

    const shipped = await place([product(PEDAS, 3)]);
    await pay(shipped);
    for (const to of ["processing", "ready_to_ship", "shipped"]) await status(shipped, to);
    assert.equal(onHand(), 97);
    assert.equal((await status(shipped, "refunded")).status, 200);
    assert.equal(onHand(), 97, "already shipped: not put back by default");

    const returned = await place([product(PEDAS, 2)]);
    await pay(returned);
    for (const to of ["processing", "ready_to_ship", "shipped"]) await status(returned, to);
    assert.equal(onHand(), 95);
    assert.equal((await status(returned, "refunded", { restock: true })).status, 200);
    assert.equal(onHand(), 97, "the owner confirmed the packs came back");

    const keep = await place([product(PEDAS, 1)]);
    await pay(keep);
    assert.equal((await status(keep, "cancelled", { restock: false })).status, 200);
    assert.equal(onHand(), 96, "the owner said the packs are not coming back");
    const movements = t.db.prepare("SELECT reason, d_on_hand FROM stock_movements WHERE sku = ? AND reason = 'restock'").all(PEDAS);
    assert.equal(movements.length, 2);
  });

  it("stores a tracking number with validation, logs it, and the customer sees it", async () => {
    const id = idOf(o2);
    const track = (body) => owner.post(`/api/admin/orders/${id}/tracking`, body);
    for (const bad of [{ courier: "JNE", number: "JNE 123" }, { courier: "", number: "ABC123" }, { courier: "JNE" }, { number: "ABC123" }, { courier: "JNE", number: "x".repeat(61) }, { courier: "J".repeat(41), number: "ABC123" }, { courier: "JNE", number: "<script>" }]) {
      assert.equal((await track(bad)).status, 400, JSON.stringify(bad).slice(0, 60));
    }
    assert.equal((await owner.post("/api/admin/orders/999999/tracking", { courier: "JNE", number: "ABC123" })).status, 404);
    assert.equal((await track({ courier: "SiCepat", number: "00123/AB-9_x.1" })).status, 200);
    const d = await detail(o2);
    assert.equal(d.order.tracking_courier, "SiCepat");
    assert.equal(d.order.tracking_number, "00123/AB-9_x.1");
    assert.ok(d.events.some((e) => e.type === "tracking" && e.note === "SiCepat 00123/AB-9_x.1"));
    const view = (await t.client().get(`/api/orders/${o2.order.code}?t=${o2.token}`)).json.order;
    assert.deepEqual(view.tracking, { courier: "SiCepat", number: "00123/AB-9_x.1" });
    assert.equal((await track({ courier: "JNE", number: "CGK99" })).status, 200, "can be corrected");
    assert.equal((await detail(o2)).order.tracking_number, "CGK99");
  });

  it("keeps an internal note (never shown to the customer) with a length limit", async () => {
    const id = idOf(o1);
    assert.equal((await owner.post(`/api/admin/orders/${id}/note`, { note: "Pelanggan minta dikirim sore" })).json.order.admin_note, "Pelanggan minta dikirim sore");
    assert.equal((await owner.post(`/api/admin/orders/${id}/note`, { note: "x".repeat(1001) })).status, 400);
    const view = (await t.client().get(`/api/orders/${o1.order.code}?t=${o1.token}`)).text;
    assert.ok(!view.includes("Pelanggan minta dikirim sore") && !view.includes("admin_note"));
    assert.equal((await owner.post(`/api/admin/orders/${id}/note`, { note: "" })).json.order.admin_note, null, "can be cleared");
  });

  it("flags orders that need a human (amount mismatch), and clearing the flag needs a written note", async () => {
    t.mock.txs.get(gw(o3.order.code)).gross_amount = "1.00";
    t.mock.settle(gw(o3.order.code));
    assert.equal((await t.mock.notify(gw(o3.order.code))).json.result, "amount_mismatch");
    const flagged = (await owner.get("/api/admin/orders?attention=1")).json;
    assert.deepEqual(flagged.rows.map((r) => r.code), [o3.order.code]);
    assert.equal(flagged.rows[0].attention, "amount_mismatch");
    assert.equal((await owner.get("/api/admin/summary")).json.attention, 1);
    const id = idOf(o3);
    assert.equal((await owner.post(`/api/admin/orders/${id}/attention/clear`, {})).status, 400);
    assert.equal((await owner.post("/api/admin/orders/999999/attention/clear", { note: "x" })).status, 404, "unknown order: a clean 404 (not a database error)");
    const cleared = await owner.post(`/api/admin/orders/${id}/attention/clear`, { note: "Selisih Rp1 sudah dikonfirmasi lewat WhatsApp" });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.json.order.attention, null);
    assert.ok(cleared.json.events.some((e) => e.type === "attention_cleared" && /Selisih/.test(e.note)));
    assert.equal((await owner.get("/api/admin/orders?attention=1")).json.total, 0);
  });

  it("re-checks a payment with the gateway on demand, for a notification that never arrived", async () => {
    t.mock.settle(gw(o1.order.code)); // paid at the bank; no notification
    assert.equal((await detail(o1)).order.status, "pending_payment");
    const r = await owner.post(`/api/admin/orders/${idOf(o1)}/recheck`, {});
    assert.equal(r.status, 200);
    assert.equal(r.json.order.status, "paid");
    assert.equal(r.json.payments[0].status, "paid");
    assert.equal((await owner.post("/api/admin/orders/999999/recheck", {})).status, 404);
  });

  it("erases a customer's personal data once the order is finished (UU PDP), keeping the sales record", async () => {
    const id = idOf(o3);
    const early = await owner.post(`/api/admin/orders/${id}/anonymize`, {});
    assert.equal(early.status, 409, "an open order still needs the customer's details");
    assert.equal(early.json.error.code, "not_final");
    await status(o3, "cancelled");
    const done = await owner.post(`/api/admin/orders/${id}/anonymize`, {});
    assert.equal(done.status, 200);
    const o = done.json.order;
    assert.equal(o.customer_name, "[dihapus]");
    assert.equal(o.address_line, "[dihapus]");
    for (const field of ["customer_phone", "customer_email", "district", "village", "postal_code", "delivery_notes", "admin_note"]) assert.equal(o[field], null, field);
    assert.ok(o.anonymized_at);
    assert.equal(o.total, o3.order.total, "the amounts stay for bookkeeping");
    assert.equal(o.code, o3.order.code);
    assert.equal((await t.client().post("/api/orders/lookup", { code: o3.order.code, phone: "0899 8888 7777" })).status, 404, "the old phone number no longer finds it");
    assert.ok(done.json.events.some((e) => e.type === "anonymized"));
  });

  it("reports counts, today's takings and low stock on the dashboard", async () => {
    const s = (await owner.get("/api/admin/summary")).json;
    assert.deepEqual(s.counts, { pending_payment: 2, paid: 1 });
    assert.equal(s.today.orders, 1);
    assert.equal(s.today.revenue, o2.order.total);
    assert.equal(s.last7days.revenue, o2.order.total);
    assert.equal(s.orderingOpen, true);
    assert.deepEqual(s.readiness, { ok: true, failing: [] });
    assert.equal(s.awaitingVerification, 0);
    assert.deepEqual(s.lowStock, []);
    await owner.post(`/api/admin/products/${PEDAS}/stock`, { onHand: 12 });
    const low = (await owner.get("/api/admin/summary")).json.lowStock;
    assert.deepEqual(low, [{ sku: PEDAS, name: "Pedas Nampol", available: 10 }], "12 on hand - 2 reserved by the open trio = 10 available");
    await status(o2, "cancelled");
    const after = (await owner.get("/api/admin/summary")).json;
    assert.equal(after.today.revenue, 0, "a cancelled order is not takings");
    assert.equal(after.counts.cancelled, 1);
  });

  it("deletes proof files from disk when personal data is erased", async () => {
    const m = await place([product(PEDAS)], { paymentMethod: "manual_transfer" });
    await t.client().post(`/api/orders/${m.order.code}/proof?t=${m.token}`, { dataBase64: PNG.toString("base64") });
    const dir = path.join(t.cfg.dataDir, "uploads", "proofs");
    assert.equal(fs.readdirSync(dir).length, 1);
    assert.equal((await status(m, "cancelled")).status, 200, "an order under verification can be cancelled");
    assert.equal((await owner.post(`/api/admin/orders/${idOf(m)}/anonymize`, {})).status, 200);
    assert.equal(fs.readdirSync(dir).length, 0, "the screenshot of the transfer is gone");
    assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM payment_proofs").get().n, 0);
  });
});

describe("catalogue, stock, shipping and promotions", () => {
  let t;
  let owner;
  const quote = async (items, extra = {}) =>
    (await t.client().post("/api/cart/quote", { items, destination: { province: "Jawa Timur", city: "Kota Surabaya" }, shippingRateId: 1, ...extra })).json;
  const publicProduct = async (sku) => (await t.client().get("/api/catalog")).json.products.find((p) => p.sku === sku);
  const place = async (items, extra = {}) => (await t.client().post("/api/orders", orderBody(items, extra))).json;
  beforeEach(async () => ({ t, owner } = await setup()));
  afterEach(() => t.close());

  describe("products and stock", () => {
    it("a price change applies to new orders only; orders already placed keep the price they were made at", async () => {
      const before = await place([product(PEDAS)]);
      const r = await owner.put(`/api/admin/products/${PEDAS}`, { price: 21_500 });
      assert.equal(r.status, 200);
      assert.equal(r.json.products.find((p) => p.sku === PEDAS).price, 21_500);
      assert.equal((await publicProduct(PEDAS)).price, 21_500);
      assert.equal((await quote([product(PEDAS)])).subtotal, 21_500);
      const after = await place([product(PEDAS)]);
      assert.equal(after.order.subtotal, 21_500);
      const old = (await t.client().get(`/api/orders/${before.order.code}?t=${before.token}`)).json.order;
      assert.equal(old.subtotal, 20_000);
      assert.equal(old.items[0].unitPrice, 20_000);
      assert.equal(old.total, before.order.total);
    });

    it("validates prices, and clearing a price takes the product (and the shop) offline until it is set again", async () => {
      for (const price of [500, 10_000_001, 1999.5, "abc", -5, true]) assert.equal((await owner.put(`/api/admin/products/${PEDAS}`, { price })).status, 400, String(price));
      assert.equal((await owner.put("/api/admin/products/no-such-sku", { price: 20_000 })).status, 404);
      assert.equal((await t.client().get("/api/store")).json.orderingOpen, true);
      assert.equal((await owner.put(`/api/admin/products/${PEDAS}`, { price: null })).status, 200);
      const q = await quote([product(PEDAS)]);
      assert.equal(q.canCheckout, false);
      assert.ok(q.issues.some((i) => i.code === "not_priced"));
      assert.equal((await t.client().get("/api/store")).json.orderingOpen, false, "the go-live check fails, so ordering closes by itself");
      assert.equal((await t.client().post("/api/orders", orderBody([product(MANIS)]))).status, 503);
      await owner.put(`/api/admin/products/${PEDAS}`, { price: 20_000 });
      assert.equal((await t.client().get("/api/store")).json.orderingOpen, true);
    });

    it("disabling a product hides it, refuses it in the cart, and also stops the bundles that contain it", async () => {
      assert.equal((await owner.put(`/api/admin/products/${MANIS}`, { enabled: false })).status, 200);
      assert.equal(await publicProduct(MANIS), undefined);
      assert.ok((await quote([product(MANIS)])).issues.some((i) => i.code === "unknown_product"));
      const duo = await quote([bundle("duo", "A")]);
      assert.equal(duo.canCheckout, false);
      assert.ok(duo.issues.some((i) => i.code === "invalid_composition"), "the Mixed Duo contains the disabled product");
      assert.equal((await t.client().post("/api/orders", orderBody([bundle("trio", "A")]))).status, 400);
      const bundles = (await t.client().get("/api/catalog")).json.bundles;
      assert.deepEqual(bundles, [], "every composition contains Manis Ngegas, so no bundle is offered");
      const admin = (await owner.get("/api/admin/catalog")).json;
      assert.deepEqual(admin.bundles.find((b) => b.code === "duo").compositions[0].disabledProducts, [MANIS], "the dashboard can say why");
      assert.equal((await t.client().get("/api/store")).json.orderingOpen, true, "a switched-off product is a choice, not a configuration error: Pedas Nampol is still on sale");
      assert.equal((await t.client().post("/api/orders", orderBody([product(PEDAS)]))).status, 201);
      await owner.put(`/api/admin/products/${MANIS}`, { enabled: true });
      assert.equal((await quote([bundle("duo", "A")])).canCheckout, true);
    });

    it("switching off every product closes the shop", async () => {
      await owner.put(`/api/admin/products/${PEDAS}`, { enabled: false });
      await owner.put(`/api/admin/products/${MANIS}`, { enabled: false });
      assert.equal((await t.client().get("/api/store")).json.orderingOpen, false);
    });

    it("limits per order are configurable", async () => {
      assert.equal((await owner.put(`/api/admin/products/${PEDAS}`, { maxPerOrder: 3 })).status, 200);
      assert.ok((await quote([product(PEDAS, 4)])).issues.some((i) => i.code === "max_per_order"));
      assert.equal((await quote([product(PEDAS, 3)])).canCheckout, true);
      assert.equal((await owner.put(`/api/admin/products/${PEDAS}`, { maxPerOrder: 0 })).status, 400);
    });

    it("sets stock by hand, records the movement, and refuses to go below what is already reserved", async () => {
      const held = await place([product(PEDAS, 4)]);
      assert.equal(held.order.status, "pending_payment");
      const low = await owner.post(`/api/admin/products/${PEDAS}/stock`, { onHand: 3 });
      assert.equal(low.status, 409);
      assert.equal(low.json.error.code, "stock_below_reserved");
      assert.equal(low.json.error.details.reserved, 4);
      assert.equal((await owner.post(`/api/admin/products/${PEDAS}/stock`, { onHand: 250, note: "Batch baru masuk" })).status, 200);
      assert.deepEqual(stockOf(t.db, PEDAS), { on_hand: 250, reserved: 4 });
      const move = t.db.prepare("SELECT * FROM stock_movements WHERE reason = 'adjust'").get();
      assert.equal(move.d_on_hand, 150);
      assert.equal(move.note, "Batch baru masuk");
      assert.ok(move.admin_id, "who did it");
      for (const onHand of [-1, 1.5, "x", 1_000_001, null]) assert.equal((await owner.post(`/api/admin/products/${PEDAS}/stock`, { onHand })).status, 400, String(onHand));
      assert.equal((await owner.post("/api/admin/products/no-such-sku/stock", { onHand: 5 })).status, 409);
    });

    it("running out of stock shows as sold out and refuses the order; a restock reopens it", async () => {
      assert.equal((await owner.post(`/api/admin/products/${MANIS}/stock`, { onHand: 0 })).status, 200);
      assert.equal((await publicProduct(MANIS)).stock, "out");
      const q = await quote([product(MANIS)]);
      assert.equal(q.canCheckout, false);
      assert.ok(q.issues.some((i) => i.code === "insufficient_stock"));
      assert.equal((await t.client().post("/api/orders", orderBody([product(MANIS)]))).status, 400);
      await owner.post(`/api/admin/products/${MANIS}/stock`, { onHand: 8 });
      assert.equal((await publicProduct(MANIS)).stock, "low");
      await owner.post(`/api/admin/products/${MANIS}/stock`, { onHand: 80 });
      assert.equal((await publicProduct(MANIS)).stock, "in");
      assert.equal((await t.client().get("/api/catalog")).text.includes('"onHand"'), false, "shoppers never see exact stock numbers");
    });
  });

  describe("bundles", () => {
    const duo = async () => (await t.client().get("/api/catalog")).json.bundles.find((b) => b.code === "duo").compositions[0];

    it("a fixed bundle price wins over a discount, and the saving is shown against the regular price", async () => {
      assert.deepEqual({ regular: (await duo()).regularPrice, price: (await duo()).price, savings: (await duo()).savings }, { regular: 42_000, price: 38_000, savings: 4_000 });
      const r = await owner.put("/api/admin/bundles/duo", { price: 36_000, discountType: "percent", discountValue: 50 });
      assert.equal(r.status, 200);
      assert.equal((await duo()).price, 36_000, "the fixed price wins");
      const cleared = await owner.put("/api/admin/bundles/duo", { price: null });
      assert.equal(cleared.status, 200);
      assert.equal((await duo()).price, 21_000, "no fixed price: the 50% discount applies");
      assert.equal((await duo()).savings, 21_000);
      await owner.put("/api/admin/bundles/duo", { discountType: "amount", discountValue: 5_000 });
      assert.equal((await duo()).price, 37_000);
      await owner.put("/api/admin/bundles/duo", { discountType: null });
      assert.equal((await duo()).price, null, "no price and no discount: not for sale");
      assert.ok((await quote([bundle("duo", "A")])).issues.some((i) => i.code === "not_priced"));
      assert.equal((await t.client().get("/api/store")).json.orderingOpen, true, "unpriced bundles never block single-pack sales");
    });

    it("a discount that would make the price zero or negative is treated as 'not priced'", async () => {
      await owner.put("/api/admin/bundles/duo", { price: null, discountType: "amount", discountValue: 42_000 });
      assert.equal((await duo()).price, null);
      await owner.put("/api/admin/bundles/duo", { discountType: "amount", discountValue: 100_000 });
      assert.equal((await duo()).price, null);
    });

    it("validates bundle edits", async () => {
      for (const body of [{ price: 500 }, { price: "x" }, { discountType: "percent", discountValue: 91 }, { discountType: "percent", discountValue: 0 }, { discountType: "amount" }, { discountType: "bogo", discountValue: 1 }]) {
        assert.equal((await owner.put("/api/admin/bundles/duo", body)).status, 400, JSON.stringify(body));
      }
      assert.equal((await owner.put("/api/admin/bundles/nope", { price: 5000 })).status, 404);
    });

    it("a composition can be switched off, and then it cannot be bought even if a request names it", async () => {
      assert.equal((await owner.put("/api/admin/bundles/family/compositions/D", { enabled: false })).status, 200);
      const shown = (await t.client().get("/api/catalog")).json.bundles.find((b) => b.code === "family").compositions.map((c) => c.id);
      assert.deepEqual(shown, ["A", "B", "C"]);
      const q = await quote([bundle("family", "D")]);
      assert.ok(q.issues.some((i) => i.code === "invalid_composition"));
      assert.equal((await t.client().post("/api/orders", orderBody([bundle("family", "D")]))).status, 400);
      assert.equal((await owner.put("/api/admin/bundles/family/compositions/Z", { enabled: false })).status, 404);
      assert.equal((await owner.put("/api/admin/bundles/family/compositions/D", { enabled: "yes" })).status, 400);
      await owner.put("/api/admin/bundles/family/compositions/D", { enabled: true });
      assert.equal((await quote([bundle("family", "D")])).canCheckout, true);
    });

    it("a whole bundle can be switched off", async () => {
      await owner.put("/api/admin/bundles/trio", { enabled: false });
      assert.equal((await t.client().get("/api/catalog")).json.bundles.some((b) => b.code === "trio"), false);
      assert.ok((await quote([bundle("trio", "A")])).issues.some((i) => i.code === "unknown_bundle"));
    });
  });

  describe("shipping rates", () => {
    const rate = (extra = {}) => ({ courier: "JNE", service: "REG", province: "*", baseFee: 18_000, basePacks: 2, extraFee: 2_500, etaMinDays: 2, etaMaxDays: 4, ...extra });
    const options = async (province = "Jawa Timur", city = "Kota Surabaya", packs = 2) =>
      (await t.client().post("/api/cart/quote", { items: [product(PEDAS, packs)], destination: { province, city } })).json.shipping.options;

    it("rates can be added, changed and removed, and the shopper's options follow", async () => {
      const created = await owner.post("/api/admin/shipping-rates", rate());
      assert.equal(created.status, 200);
      const row = created.json.rates.find((r) => r.courier === "JNE");
      assert.deepEqual({ ...row, id: 0 }, { id: 0, courier: "JNE", service: "REG", province: "*", city: null, base_fee: 18_000, base_packs: 2, extra_fee: 2_500, eta_min_days: 2, eta_max_days: 4, enabled: 1 });
      assert.ok((await options()).some((o) => o.label === "JNE REG" && o.fee === 18_000 && o.eta === "2-4 hari"));
      assert.equal((await options("Bali", "Kota Denpasar", 4)).find((o) => o.label === "JNE REG").fee, 18_000 + 2 * 2_500, "extra packs add the extra fee");
      assert.equal((await owner.put(`/api/admin/shipping-rates/${row.id}`, rate({ baseFee: 20_000, enabled: false }))).status, 200);
      assert.ok(!(await options()).some((o) => o.label === "JNE REG"), "a disabled rate is not offered");
      await owner.put(`/api/admin/shipping-rates/${row.id}`, rate({ baseFee: 20_000 }));
      assert.equal((await options()).find((o) => o.label === "JNE REG").fee, 20_000);
      assert.equal((await owner.delete(`/api/admin/shipping-rates/${row.id}`)).status, 200);
      assert.ok(!(await options()).some((o) => o.label === "JNE REG"));
    });

    it("the most specific rate for a courier service wins: city, then province, then everywhere", async () => {
      await owner.post("/api/admin/shipping-rates", rate({ baseFee: 30_000 }));
      await owner.post("/api/admin/shipping-rates", rate({ province: "Jawa Timur", baseFee: 20_000 }));
      await owner.post("/api/admin/shipping-rates", rate({ province: "Jawa Timur", city: "Surabaya", baseFee: 12_000 }));
      const fee = async (province, city) => (await options(province, city)).find((o) => o.label === "JNE REG").fee;
      assert.equal(await fee("Jawa Timur", "Kota Surabaya"), 12_000);
      assert.equal(await fee("Jawa Timur", "Kabupaten Malang"), 20_000);
      assert.equal(await fee("Sumatera Utara", "Kota Medan"), 30_000);
    });

    it("validates rates: province, money, packs and delivery estimate", async () => {
      for (const bad of [rate({ province: "Atlantis" }), rate({ baseFee: -1 }), rate({ baseFee: 1.5 }), rate({ basePacks: 0 }), rate({ extraFee: -5 }), rate({ courier: "" }), rate({ service: "" }), rate({ etaMinDays: 5, etaMaxDays: 2 }), rate({ baseFee: 20_000_000 })]) {
        assert.equal((await owner.post("/api/admin/shipping-rates", bad)).status, 400, JSON.stringify(bad));
      }
      assert.equal((await owner.put("/api/admin/shipping-rates/99999", rate())).status, 404);
    });

    it("free shipping above a threshold is configured in settings and applied by the server", async () => {
      assert.equal((await owner.put("/api/admin/settings", { free_shipping_min: 100_000 })).status, 200);
      const below = await quote([product(PEDAS, 4)]);
      assert.equal(below.subtotal, 80_000);
      assert.equal(below.shipping.fee, 21_000, "80,000 is below the threshold: 15,000 for 2 packs + 2 extra packs x 3,000");
      const above = await quote([product(PEDAS, 5)]);
      assert.equal(above.shipping.fee, 0);
      assert.equal(above.total, 100_000);
    });
  });

  describe("discount codes", () => {
    const code = (extra = {}) => ({ code: "hemat10", type: "percent", value: 10, ...extra });
    const withCode = async (c, items = [product(PEDAS, 2)]) => quote(items, { discountCode: c });

    it("creates, lists, updates and deletes codes; the code is stored in capitals", async () => {
      const created = await owner.post("/api/admin/discounts", code({ maxDiscount: 5_000, minSubtotal: 30_000, maxUses: 50, description: "Promo pembukaan" }));
      assert.equal(created.status, 200);
      assert.deepEqual(created.json.codes.map((c) => c.code), ["HEMAT10"]);
      assert.equal(created.json.codes[0].max_discount, 5_000);
      assert.equal(created.json.codes[0].uses, 0);
      assert.equal((await owner.post("/api/admin/discounts", code())).status, 409, "duplicate");
      assert.equal((await owner.put("/api/admin/discounts/hemat10", { type: "amount", value: 7_000 })).json.codes[0].value, 7_000);
      assert.equal((await owner.get("/api/admin/discounts")).json.codes.length, 1);
      assert.equal((await owner.delete("/api/admin/discounts/hemat10")).json.codes.length, 0);
      assert.equal((await owner.put("/api/admin/discounts/NOPE", { type: "amount", value: 1000 })).status, 404);
    });

    it("validates codes", async () => {
      for (const bad of [code({ code: "ab" }), code({ code: "has space" }), code({ type: "bogo" }), code({ value: 0 }), code({ value: 101 }), code({ type: "amount", value: 0 }), code({ startsAt: "besok", endsAt: "lusa" }), code({ startsAt: "2030-02-01", endsAt: "2030-01-01" }), code({ maxUses: 0 }), code({ minSubtotal: -1 })]) {
        assert.equal((await owner.post("/api/admin/discounts", bad)).status, 400, JSON.stringify(bad));
      }
    });

    it("percent codes are capped, amount codes never exceed the subtotal, free-shipping codes remove the shipping fee", async () => {
      await owner.post("/api/admin/discounts", code({ maxDiscount: 3_000 }));
      await owner.post("/api/admin/discounts", code({ code: "POTONG50", type: "amount", value: 50_000 }));
      await owner.post("/api/admin/discounts", code({ code: "ONGKIR", type: "free_shipping", value: 0 }));
      const capped = await withCode("hemat10");
      assert.equal(capped.subtotal, 40_000);
      assert.equal(capped.discount.amount, 3_000, "10% would be 4,000 but the cap is 3,000");
      assert.equal(capped.total, 40_000 - 3_000 + capped.shipping.fee);
      const big = await withCode("potong50");
      assert.equal(big.discount.amount, 40_000, "never more than the subtotal");
      assert.equal(big.total, big.shipping.fee);
      const ship = await withCode("ongkir");
      assert.equal(ship.shipping.fee, 0);
      assert.equal(ship.total, 40_000);
      assert.equal((await place([product(PEDAS, 2)], { discountCode: "ongkir" })).order.total, 40_000, "and the order is created with the server-computed amount");
    });

    it("minimum spend, dates, switch-off and unknown codes are all refused with a clear reason", async () => {
      await owner.post("/api/admin/discounts", code({ minSubtotal: 100_000 }));
      await owner.post("/api/admin/discounts", code({ code: "LUSA", startsAt: new Date(Date.now() + 2 * 86_400_000).toISOString() }));
      await owner.post("/api/admin/discounts", code({ code: "LEWAT", startsAt: "2020-01-01", endsAt: "2020-02-01" }));
      await owner.post("/api/admin/discounts", code({ code: "MATI", enabled: false }));
      const reason = async (c) => (await withCode(c)).discount.reason;
      assert.match(await reason("hemat10"), /Belanja minimum.*100\.000/);
      assert.match(await reason("lusa"), /belum berlaku/);
      assert.match(await reason("lewat"), /sudah berakhir/);
      assert.match(await reason("mati"), /tidak dikenal/);
      assert.match(await reason("TIDAKADA"), /tidak dikenal/);
      const refused = await t.client().post("/api/orders", orderBody([product(PEDAS, 2)], { discountCode: "mati" }));
      assert.equal(refused.status, 400);
      assert.equal(refused.json.error.code, "discount_invalid");
    });

    it("a code with limited uses is used up exactly, even when two shoppers race for the last use", async () => {
      await owner.post("/api/admin/discounts", code({ code: "TERBATAS", maxUses: 2 }));
      const [a, b, c] = await Promise.all([1, 2, 3].map(() => t.client().post("/api/orders", orderBody([product(PEDAS)], { discountCode: "terbatas" }))));
      const statuses = [a.status, b.status, c.status];
      assert.equal(statuses.filter((s) => s === 201).length, 2, `exactly two orders get the code (${statuses})`);
      assert.ok(statuses.every((s) => [201, 400, 409].includes(s)), "the loser is told the code is used up (400 at quote time, 409 if it lost the race at the last moment)");
      const uses = t.db.prepare("SELECT uses FROM discount_codes WHERE code = 'TERBATAS'").get().uses;
      assert.equal(uses, 2);
      assert.match((await withCode("terbatas")).discount.reason, /habis dipakai/);
    });
  });
});

describe("settings and the go-live gate", () => {
  let t;
  let owner;
  afterEach(() => t.close());

  it("a brand-new shop is closed, says exactly why, and opens only when the owner has filled in every required item", async () => {
    ({ t, owner } = await setup({ open: false }));
    const guest = t.client();
    const failing = async () => (await owner.get("/api/admin/readiness")).json.checks.filter((c) => c.required && !c.ok).map((c) => c.id);
    const start = await failing();
    assert.deepEqual(start.sort(), ["identity", "payments", "policies_approved", "policy_fields", "prices", "shipping", "stock"].sort());
    const refused = await owner.put("/api/admin/settings", { ordering_enabled: true });
    assert.equal(refused.status, 409);
    assert.equal(refused.json.error.code, "not_ready");
    assert.deepEqual(refused.json.error.details.failing.map((f) => f.id).sort(), start.sort(), "the message lists every missing item");
    assert.equal(getSettings(t.db).ordering_enabled, false, "the refused switch was not half-applied");
    assert.equal((await guest.get("/api/store")).json.orderingOpen, false);
    const closed = await guest.post("/api/orders", orderBody([product(PEDAS)]));
    assert.equal(closed.status, 503);
    assert.equal(closed.json.error.code, "ordering_closed");

    await owner.put(`/api/admin/products/${PEDAS}`, { price: 25_000 });
    await owner.put(`/api/admin/products/${MANIS}`, { price: 25_000 });
    assert.ok(!(await failing()).includes("prices"));
    await owner.post(`/api/admin/products/${PEDAS}/stock`, { onHand: 40 });
    assert.ok(!(await failing()).includes("stock"));
    await owner.post("/api/admin/shipping-rates", { courier: "JNE", service: "REG", province: "*", baseFee: 15_000, basePacks: 2, extraFee: 3_000 });
    assert.ok(!(await failing()).includes("shipping"));
    assert.equal((await owner.put("/api/admin/settings", { payment_methods: { qris: true } })).status, 200);
    assert.ok(!(await failing()).includes("payments"), "QRIS counts because the gateway key is configured on the server");
    await owner.put("/api/admin/settings", { address: "Jl. Uji Coba No. 1, Surabaya", email: "toko@contoh.test" });
    assert.ok(!(await failing()).includes("identity"));
    await owner.put("/api/admin/settings", { processing_time: "1-2 hari kerja", return_window_days: 3, damage_report_hours: 24, refund_policy: "Teks uji coba." });
    assert.ok((await failing()).includes("policy_fields"), "the retention statement for the privacy policy is part of the list too");
    await owner.put("/api/admin/settings", { data_retention: "Teks uji coba." });
    assert.ok(!(await failing()).includes("policy_fields"));
    assert.deepEqual(await failing(), ["policies_approved"]);

    const last = await owner.put("/api/admin/settings", { policies_approved: true, ordering_enabled: true });
    assert.equal(last.status, 200);
    assert.equal(last.json.readiness.orderingOpen, true);
    const store = (await guest.get("/api/store")).json;
    assert.equal(store.orderingOpen, true);
    assert.deepEqual(store.paymentMethods.map((m) => m.id), ["qris"], "only the enabled method is offered");
    assert.equal(store.hasBundlePrices, false);
    const first = await guest.post("/api/orders", orderBody([product(PEDAS)]));
    assert.equal(first.status, 201, JSON.stringify(first.json));
    assert.equal((await guest.post("/api/orders", orderBody([bundle("duo", "A")]))).status, 400, "bundles stay unavailable until they have a price");
    await owner.put("/api/admin/bundles/duo", { price: 45_000 });
    await owner.post(`/api/admin/products/${MANIS}/stock`, { onHand: 40 });
    const duo = await guest.post("/api/orders", orderBody([bundle("duo", "A")]));
    assert.equal(duo.status, 201, JSON.stringify(duo.json));

    assert.equal((await owner.put("/api/admin/settings", { ordering_enabled: false })).status, 200);
    assert.equal((await guest.get("/api/store")).json.orderingOpen, false, "switching off closes the shop at once");
    assert.equal((await owner.put("/api/admin/settings", { ordering_enabled: true })).status, 200);
    await owner.put("/api/admin/settings", { policies_approved: false });
    assert.equal((await guest.get("/api/store")).json.orderingOpen, false, "withdrawing approval closes it again");
  });

  it("validates settings and never applies a bad batch partially", async () => {
    ({ t, owner } = await setup());
    const put = (body) => owner.put("/api/admin/settings", body);
    for (const bad of [
      { nonsense: 1 }, { whatsapp: "abc" }, { whatsapp: "12345" }, { shopee_url: "http://shopee.example/x" }, { shopee_url: "javascript:alert(1)" }, { email: "bukan-email" },
      { payment_methods: { paypal: true } }, { payment_methods: { qris: "ya" } }, { expiry_qris_min: 1 }, { expiry_va_min: 99999 }, { order_max_hours: 0 }, { service_fee: -1 }, { max_packs_per_order: 0 },
      { bank_account_number: "abc" }, { store_name: "" }, { store_name: "x".repeat(81) }, { ordering_enabled: "true" }, { return_window_days: 61 }, { free_shipping_min: 500 },
    ]) assert.equal((await put(bad)).status, 400, JSON.stringify(bad));
    const mixed = await put({ store_name: "Nama Baru", expiry_qris_min: 1 });
    assert.equal(mixed.status, 400);
    assert.equal(getSettings(t.db).store_name, "Keripik Goyang", "one bad value rejects the whole request");
    const ok = await put({ store_name: "Keripik Goyang Asli", whatsapp: "+62 852-3579-4884", business_hours: "Senin-Sabtu 09.00-17.00" });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.settings.whatsapp, "6285235794884", "stored in one canonical form");
    assert.equal(ok.json.settings.store_name, "Keripik Goyang Asli");
    assert.equal(ok.json.settings.expiry_qris_min, 30, "untouched settings keep their values");
    assert.equal(ok.json.gatewayConfigured, true);
    assert.equal(ok.json.gatewayEnvironment, "sandbox");
    assert.ok(!JSON.stringify(ok.json).includes("SB-Mid-server"), "the gateway key is never returned");
    const cleared = await put({ business_hours: null, certifications: null });
    assert.equal(cleared.json.settings.business_hours, null, "optional fields can be cleared");
  });

  it("when stock runs out the shop closes by itself, other settings can still be saved, and it reopens after a restock", async () => {
    ({ t, owner } = await setup());
    const guest = t.client();
    await owner.post(`/api/admin/products/${PEDAS}/stock`, { onHand: 0 });
    await owner.post(`/api/admin/products/${MANIS}/stock`, { onHand: 0 });
    assert.equal((await guest.get("/api/store")).json.orderingOpen, false);
    const summary = (await owner.get("/api/admin/summary")).json;
    assert.equal(summary.orderingOpen, false);
    assert.deepEqual(summary.readiness.failing, ["Stok produk sudah diisi"], "the dashboard says why");
    assert.equal(getSettings(t.db).ordering_enabled, true, "the owner's switch is still on");
    assert.equal((await owner.put("/api/admin/settings", { business_hours: "Senin-Jumat" })).status, 200, "unrelated settings can still be saved (this used to be refused)");
    const reopen = await owner.put("/api/admin/settings", { ordering_enabled: true });
    assert.equal(reopen.status, 409, "explicitly asking to open when it cannot is explained, not ignored");
    assert.deepEqual(reopen.json.error.details.failing.map((f) => f.id), ["stock"]);
    await owner.post(`/api/admin/products/${PEDAS}/stock`, { onHand: 30 });
    assert.equal((await guest.get("/api/store")).json.orderingOpen, true, "no switch needed: it reopens as soon as the list is complete again");
  });

  it("the official WhatsApp number is the default, and changing it changes every link the site builds", async () => {
    ({ t, owner } = await setup());
    const guest = t.client();
    assert.equal((await guest.get("/api/store")).json.whatsapp.number, "6285235794884");
    assert.match((await guest.get("/api/store")).json.whatsapp.general, /^https:\/\/wa\.me\/6285235794884\?text=/);
    await owner.put("/api/admin/settings", { whatsapp: "081200001111" });
    const links = (await guest.get("/api/store")).json.whatsapp;
    assert.equal(links.number, "6281200001111");
    for (const key of ["general", "website", "payment", "complaint"]) assert.match(links[key], /^https:\/\/wa\.me\/6281200001111\?text=/, key);
  });

  it("the settings page reports which payment methods really work and why others do not", async () => {
    ({ t, owner } = await setup({ gateway: false }));
    const s = (await owner.get("/api/admin/settings")).json;
    assert.equal(s.gatewayConfigured, false);
    const by = Object.fromEntries(s.methods.map((m) => [m.id, m]));
    assert.equal(by.qris.usable, false);
    assert.match(by.qris.reason, /belum dikonfigurasi/);
    assert.equal(by.manual_transfer.usable, true);
  });
});

describe("users and the audit trail", () => {
  let t;
  let owner;
  beforeEach(async () => ({ t, owner } = await setup()));
  afterEach(() => t.close());

  it("the owner adds staff; weak passwords, duplicates, bad roles and bad names are refused", async () => {
    const add = (body) => owner.post("/api/admin/users", body);
    const ok = await add({ username: "Gudang.Satu", password: "Gudang-passw0rd!Long" });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.json.users.map((u) => [u.username, u.role]), [[ADMIN.username, "owner"], ["gudang.satu", "staff"]], "lower-cased; staff is the default role");
    assert.ok(!JSON.stringify(ok.json).includes("scrypt"), "password hashes are never returned");
    assert.equal((await add({ username: "gudang.satu", password: "Gudang-passw0rd!Long" })).status, 409, "duplicate (it used to be a database error)");
    assert.equal((await add({ username: "GUDANG.SATU", password: "Gudang-passw0rd!Long" })).status, 409, "case-insensitive duplicate");
    assert.equal((await add({ username: "lemah", password: "lemah" })).json.error.code, "weak_password");
    assert.equal((await add({ username: "peran.salah", password: "Gudang-passw0rd!Long", role: "admin" })).status, 400);
    for (const username of ["a b", "ab", "x".repeat(41), "Rp$", ""]) assert.equal((await add({ username, password: "Gudang-passw0rd!Long" })).status, 400, username);
    assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM admin_users").get().n, 2);
    const login = await t.client().login("gudang.satu", "Gudang-passw0rd!Long");
    assert.equal(login.json.user.role, "staff");
  });

  it("nobody can disable their own account (they could lock the shop out)", async () => {
    const r = await owner.post("/api/admin/users/1/disable", { disabled: true });
    assert.equal(r.status, 409);
    assert.equal(r.json.error.code, "self");
    assert.equal((await owner.get("/api/admin/me")).status, 200);
  });

  it("the audit trail records who changed what, and never stores passwords, hashes or tokens", async () => {
    await owner.put(`/api/admin/products/${PEDAS}`, { price: 22_000 });
    await owner.post(`/api/admin/products/${PEDAS}/stock`, { onHand: 90, note: "Opname" });
    await owner.put("/api/admin/settings", { business_hours: "Setiap hari" });
    await owner.post("/api/admin/users", { username: "baru.staff", password: "Baru-passw0rd!Long" });
    await owner.post("/api/admin/discounts", { code: "AUDIT", type: "percent", value: 5 });
    const rows = (await owner.get("/api/admin/audit")).json.rows;
    const actions = rows.map((r) => r.action);
    for (const expected of ["login", "product_update", "stock_set", "settings_update", "user_create", "discount_create"]) assert.ok(actions.includes(expected), expected);
    assert.ok(rows.every((r) => r.username === ADMIN.username && r.at), "every entry names the person and the time");
    assert.deepEqual(JSON.parse(rows.find((r) => r.action === "settings_update").detail), { keys: ["business_hours"] }, "settings changes list the keys, not the values");
    const text = JSON.stringify(rows);
    for (const secret of [ADMIN.password, "Baru-passw0rd!Long", "scrypt$", owner.csrf, owner.cookies.get("kg_admin")]) assert.ok(!text.includes(secret), `the audit trail leaked ${secret.slice(0, 8)}`);
    assert.equal(rows[0].action, "discount_create", "newest first");
  });
});

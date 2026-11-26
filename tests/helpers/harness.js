// Test harness: boots the real server on a random port with a throw-away database and a mock Midtrans.
// All prices, stock and settings used by tests are TEST VALUES set here; the shipped app starts with none of them.
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../../server/lib/config.js";
import { createContext } from "../../server/context.js";
import { createServer } from "../../server/app.js";
import { setSettings } from "../../server/lib/settings.js";
import { createAdmin } from "../../server/lib/auth.js";
import { startMockMidtrans } from "./mock-midtrans.js";

export const SERVER_KEY = "SB-Mid-server-TESTONLY-0000000000";
export const TEST_PRICE = { pedas: 20_000, manis: 22_000 };
export const ADMIN = { username: "owner.test", password: "Test-passw0rd!Long" };

/** A tiny HTTP client that keeps cookies, like a browser tab. */
export class Client {
  constructor(base) {
    this.base = base;
    this.cookies = new Map();
    this.csrf = null;
  }
  async request(method, urlPath, body, headers = {}) {
    const h = { ...headers };
    if (body !== undefined && !h["Content-Type"]) h["Content-Type"] = "application/json";
    if (this.cookies.size) h.Cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    if (this.csrf && !["GET", "HEAD"].includes(method)) h["X-CSRF-Token"] = this.csrf;
    const res = await fetch(`${this.base}${urlPath}`, { method, headers: h, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body), redirect: "manual" });
    for (const line of res.headers.getSetCookie?.() ?? []) {
      const [pair] = line.split(";");
      const i = pair.indexOf("=");
      const name = pair.slice(0, i);
      const value = decodeURIComponent(pair.slice(i + 1));
      if (/Max-Age=0/i.test(line) || value === "") this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    return { status: res.status, json, text, headers: res.headers };
  }
  get(p, h) { return this.request("GET", p, undefined, h); }
  post(p, b, h) { return this.request("POST", p, b ?? {}, h); }
  put(p, b, h) { return this.request("PUT", p, b ?? {}, h); }
  delete(p, h) { return this.request("DELETE", p, undefined, h); }
  async login(username = ADMIN.username, password = ADMIN.password) {
    const r = await this.post("/api/admin/login", { username, password });
    if (r.status === 200) this.csrf = r.json.csrf;
    return r;
  }
}

/** A request sent exactly as written (fetch would tidy paths and refuse some headers), with the raw response bytes. */
export function raw(base, { method = "GET", path: target = "/", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(base);
    const h = { ...(body !== undefined ? { "Content-Length": Buffer.byteLength(body) } : {}), ...headers };
    const req = http.request({ host: u.hostname, port: u.port, method, path: target, headers: h }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const buffer = Buffer.concat(chunks);
        resolve({ status: res.statusCode, headers: res.headers, buffer, text: buffer.toString("utf8") });
      });
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/**
 * Boots everything. Options:
 *   gateway  start the mock Midtrans and configure the server key (default true)
 *   open     prepare a fully "go-live ready" shop with test prices, stock, shipping and payment methods (default true)
 */
export async function boot({ gateway = true, open = true, overrides = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kgshop-"));
  const mock = gateway ? await startMockMidtrans({ serverKey: SERVER_KEY }) : null;
  const cfg = loadConfig({ NODE_ENV: "test" }, { dataDir: dir, midtrans: { serverKey: gateway ? SERVER_KEY : "", baseUrl: mock?.url ?? "https://api.sandbox.midtrans.com" }, ...overrides });
  const app = createContext({ cfg });
  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  if (mock) mock.webhookUrl = `${base}/api/webhooks/midtrans`;
  const ctx = { app, db: app.db, cfg, dir, base, mock, clock: app.clock, server };
  ctx.client = () => new Client(base);
  await createAdmin(app.db, { username: ADMIN.username, password: ADMIN.password, role: "owner" });
  if (open) openShop(ctx);

  ctx.close = async () => {
    app.limiter.clear();
    await new Promise((resolve) => (server.closeAllConnections?.(), server.close(resolve)));
    if (mock) await mock.close();
    app.db.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  };
  return ctx;
}

/** TEST VALUES: makes the shop pass the go-live checklist. */
export function openShop({ db }, { stock = 100, methods = { qris: true, bca_va: true, bni_va: true, bri_va: true, manual_transfer: true } } = {}) {
  db.prepare("UPDATE products SET price = ? WHERE sku = 'pedas-nampol'").run(TEST_PRICE.pedas);
  db.prepare("UPDATE products SET price = ? WHERE sku = 'manis-ngegas'").run(TEST_PRICE.manis);
  db.prepare("UPDATE stock SET on_hand = ?, reserved = 0").run(stock);
  db.prepare("UPDATE bundles SET price = 38000 WHERE code = 'duo'").run(); // regular 42,000 -> saves 4,000
  db.prepare("UPDATE bundles SET price = 58000 WHERE code = 'trio'").run(); // regular 62,000 / 64,000
  db.prepare("UPDATE bundles SET discount_type = 'percent', discount_value = 10 WHERE code = 'family'").run(); // 10% off regular
  db.prepare("DELETE FROM shipping_rates").run();
  db.prepare("INSERT INTO shipping_rates (courier, service, province, base_fee, base_packs, extra_fee, eta_min_days, eta_max_days) VALUES ('TEST', 'Reguler', '*', 15000, 2, 3000, 2, 4)").run();
  db.prepare("INSERT INTO shipping_rates (courier, service, province, base_fee, base_packs, extra_fee) VALUES ('TEST', 'Kilat', 'Jawa Timur', 25000, 2, 4000)").run();
  setSettings(db, {
    ordering_enabled: true,
    payment_methods: methods,
    bank_account_number: "0123456789",
    bank_account_holder: "PT CONTOH UJI",
    address: "Jl. Contoh Uji No. 1, Surabaya",
    email: "halo@contoh.test",
    processing_time: "1-2 hari kerja setelah pembayaran",
    return_window_days: 3,
    damage_report_hours: 24,
    refund_policy: "Teks uji coba.",
    data_retention: "Teks uji coba.",
    policies_approved: true,
  });
}

export const KEY = () => `idem-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}-padding`;

export const customer = { name: "Budi Santoso", phone: "0812 3456 7890", email: "budi@contoh.test" };
export const address = { line: "Jl. Mawar No. 5 RT 02 RW 03", province: "Jawa Timur", city: "Kota Surabaya", district: "Gubeng", village: "Airlangga", postalCode: "60286" };

/** A valid checkout request body; override any part. */
export function orderBody(items, extra = {}) {
  // Fresh copies every time: tests change fields in place, and that must never leak into the next test.
  return { items, customer: { ...customer }, address: { ...address }, shippingRateId: 1, paymentMethod: "qris", idempotencyKey: KEY(), consent: true, ...extra };
}

export const product = (sku, qty = 1) => ({ type: "product", sku, qty });
export const bundle = (code, comp, qty = 1) => ({ type: "bundle", bundle: code, comp, qty });
export const PEDAS = "pedas-nampol";
export const MANIS = "manis-ngegas";

// A plain object (node:sqlite rows have a null prototype, which strict deep-equality treats as different).
export const stockOf = (db, sku) => ({ ...db.prepare("SELECT on_hand, reserved FROM stock WHERE sku = ?").get(sku) });

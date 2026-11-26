// Security and robustness: hostile input, static-file safety, origin checks, rate limits, order privacy, error handling,
// and the configuration guards. Nothing here needs the payment gateway.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { boot, raw, orderBody, product, customer, address, PEDAS } from "./helpers/harness.js";
import { loadConfig, productionProblems } from "../server/lib/config.js";
import { securityHeaders, parseCookies, etagMatches, pickEncoding, cookie } from "../server/lib/http.js";
import { sessionCookieName } from "../server/lib/auth.js";

describe("hostile input cannot crash the server or cause a 500", () => {
  let t;
  beforeEach(async () => {
    t = await boot({ gateway: false });
  });
  afterEach(() => t.close());
  const alive = async () => assert.equal((await raw(t.base, { path: "/api/health" })).status, 200, "the server still answers");

  it("a malformed Cookie header is ignored (it used to throw inside the request handler)", async () => {
    for (const cookieHeader of ["kg_admin=%E0%A4%A", "a=%; b=%zz", "=novalue; ;;; x", `kg_admin=${"A".repeat(5000)}`, "kg_admin=%00", "__proto__=x; constructor=y"]) {
      const r = await raw(t.base, { path: "/api/admin/me", headers: { Cookie: cookieHeader } });
      assert.equal(r.status, 401, cookieHeader.slice(0, 40));
    }
    await alive();
  });

  it("malformed percent-escapes in a URL give a clean 400 or 404, never a 500", async () => {
    for (const p of ["/api/orders/%E0%A4%A", "/api/orders/%", "/api/orders/%zz/qr", "/%E0%A4%A", "/%", "/assets/%E0%A4%A.css", "/api/admin/orders/%ff"]) {
      const r = await raw(t.base, { path: p });
      assert.ok([400, 401, 404].includes(r.status), `${p} -> ${r.status}`);
    }
    await alive();
  });

  it("request targets other than /path are refused", async () => {
    assert.equal((await raw(t.base, { path: "http://evil.example/api/health" })).status, 400);
    assert.equal((await raw(t.base, { method: "OPTIONS", path: "*" })).status, 400);
    await alive();
  });

  it("an over-long URL is refused by the HTTP layer", async () => {
    const r = await raw(t.base, { path: `/${"a".repeat(30_000)}` });
    assert.ok([400, 404, 414, 431].includes(r.status), String(r.status));
    await alive();
  });

  it("bad JSON bodies get a clear 400", async () => {
    const c = t.client();
    assert.equal((await c.post("/api/cart/quote", "{not json")).json.error.code, "invalid_json");
    assert.equal((await c.post("/api/cart/quote", "")).json.error.code, "empty_body");
    for (const body of ["null", "[]", "42", '"text"', "true"]) {
      const r = await c.post("/api/cart/quote", body);
      assert.equal(r.status, 400, body);
    }
    assert.equal((await c.post("/api/orders", { items: "not a list", customer: "x", address: 5 })).status, 400);
    await alive();
  });

  it("huge bodies are refused with 413 before they are processed", async () => {
    const c = t.client();
    assert.equal((await c.post("/api/cart/quote", JSON.stringify({ items: [], pad: "x".repeat(70_000) }))).status, 413);
    assert.equal((await c.post("/api/orders/KG-X/proof", JSON.stringify({ dataBase64: "A".repeat(6 * 1024 * 1024) }))).status, 413);
    await alive();
  });

  it("prototype-pollution style bodies change nothing", async () => {
    const c = t.client();
    await c.post("/api/cart/quote", '{"__proto__":{"polluted":"yes"},"constructor":{"prototype":{"polluted":"yes"}},"items":[]}');
    await c.post("/api/orders", '{"__proto__":{"polluted":"yes"},"items":[{"type":"product","sku":"pedas-nampol","qty":1,"__proto__":{"polluted":"yes"}}]}');
    await c.post("/api/orders/lookup", '{"__proto__":{"polluted":"yes"},"code":"KG-X","phone":"0812"}');
    assert.equal({}.polluted, undefined);
    assert.equal(Object.prototype.polluted, undefined);
    await alive();
  });

  it("routes only answer the methods they offer, and no CORS headers are ever sent", async () => {
    for (const [method, p] of [["PUT", "/api/store"], ["DELETE", "/api/catalog"], ["PATCH", "/api/store"], ["OPTIONS", "/api/store"], ["POST", "/api/health"]]) {
      const r = await raw(t.base, { method, path: p });
      assert.equal(r.status, 405, `${method} ${p}`);
      assert.equal(r.headers["access-control-allow-origin"], undefined);
    }
    const read = await raw(t.base, { path: "/api/store", headers: { Origin: "http://evil.example" } });
    assert.equal(read.status, 200);
    assert.equal(read.headers["access-control-allow-origin"], undefined, "other websites cannot read API responses in a browser");
  });

  it("HEAD answers without a body", async () => {
    const r = await raw(t.base, { method: "HEAD", path: "/api/store" });
    assert.equal(r.status, 200);
    assert.equal(r.buffer.length, 0);
  });

  it("the server has request timeouts against slow-loris style connections", () => {
    assert.equal(t.server.requestTimeout, 30_000);
    assert.equal(t.server.headersTimeout, 15_000);
    assert.equal(t.server.keepAliveTimeout, 5_000);
  });

  it("a SQL-looking order code is rejected by validation; search strings are only ever bound parameters", async () => {
    const c = t.client();
    const bad = await c.post("/api/orders/lookup", { code: "KG-1' OR '1'='1", phone: "081234567890" });
    assert.equal(bad.status, 400);
    const unknown = await c.get(`/api/orders/${encodeURIComponent("KG-X' OR '1'='1")}?t=abcdefghijklmnop`);
    assert.equal(unknown.status, 404);
  });
});

describe("static files and pages", () => {
  let t;
  let site;
  let pub;
  const write = (rel, content) => {
    const file = path.join(pub, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  const padding = "<p>teks pengisi supaya berkas ini cukup besar untuk dikompres</p>\n".repeat(30);

  beforeEach(async () => {
    // The whole site lives under a folder whose own path contains a dot-directory (as on many servers).
    site = path.join(os.tmpdir(), `.kg-site-${crypto.randomBytes(4).toString("hex")}`);
    pub = path.join(site, "public");
    fs.mkdirSync(pub, { recursive: true });
    fs.writeFileSync(path.join(site, "secret.txt"), "TOP-SECRET-OUTSIDE");
    write("index.html", `<!doctype html><title>{{store_name}}</title><!--#include header--><h1>Halo {{store_name}}</h1>${padding}`);
    write("partials/header.html", "<header>HEAD-PARTIAL</header>");
    write("partials/secret.html", "SECRET-PARTIAL");
    write("page.html", "<h1>PAGE-OK</h1>");
    write("sub/index.html", "<h1>SUB-OK</h1>");
    write("404.html", "<h1>Custom 404 {{store_name}}</h1>");
    write("assets/app.js", `// ${"javascript yang cukup panjang ".repeat(60)}\nconsole.log(1);`);
    write("assets/small.js", "console.log(2);");
    write("assets/pic.webp", Buffer.alloc(2000, 5));
    write("assets/site.css", `/* ${"gaya ".repeat(200)} */ body{margin:0}`);
    write(".env", "SECRET=TOP-SECRET-ENV");
    write(".git/config", "[core] TOP-SECRET-GIT");
    write("notes.md", "# TOP-SECRET-NOTES");
    write("assets/app.js.map", '{"version":3,"TOP-SECRET-MAP":1}');
    t = await boot({ gateway: false, overrides: { publicDir: pub, baseUrl: "https://contoh.test" } });
  });
  afterEach(async () => {
    await t.close();
    fs.rmSync(site, { recursive: true, force: true });
  });
  const get = (p, headers = {}) => raw(t.base, { path: p, headers });

  it("serves pages through the template engine, even when the site folder is inside a hidden folder", async () => {
    const r = await get("/");
    assert.equal(r.status, 200);
    assert.match(r.headers["content-type"], /^text\/html; charset=utf-8/);
    assert.ok(r.text.includes("HEAD-PARTIAL"), "the partial was included");
    assert.ok(r.text.includes("Halo Keripik Goyang"), "{{store_name}} was filled in");
    assert.ok(!r.text.includes("{{") && !r.text.includes("<!--#include"), "no template syntax is left in the output");
  });

  it("serves extensionless and directory URLs", async () => {
    assert.match((await get("/page")).text, /PAGE-OK/);
    assert.match((await get("/page.html")).text, /PAGE-OK/);
    assert.match((await get("/sub")).text, /SUB-OK/);
    assert.match((await get("/sub/")).text, /SUB-OK/);
  });

  it("never serves hidden files, partials, source maps or markdown, and shows the custom 404 page", async () => {
    for (const p of ["/.env", "/.git/config", "/partials/header.html", "/partials/secret.html", "/partials", "/notes.md", "/assets/app.js.map"]) {
      const r = await get(p);
      assert.equal(r.status, 404, p);
      assert.ok(!/TOP-SECRET|SECRET-PARTIAL|HEAD-PARTIAL/.test(r.text), `${p} leaked content`);
      assert.match(r.text, /Custom 404 Keripik Goyang/);
      assert.equal(r.headers["cache-control"], "no-store");
    }
  });

  it("path traversal tricks never leave the site folder", async () => {
    const attempts = [
      "/../secret.txt", "/%2e%2e/secret.txt", "/%2E%2E%2Fsecret.txt", "/..%2fsecret.txt", "/..%5csecret.txt", "/assets/../../secret.txt",
      "/assets/..%2f..%2fsecret.txt", "//secret.txt", "/%00", "/assets/%00.js", "/....//secret.txt", "/.%2e/secret.txt", "/..;/secret.txt",
      "/%252e%252e/secret.txt", "/assets/..%5c..%5csecret.txt", "/..\\secret.txt",
    ];
    for (const p of attempts) {
      const r = await get(p);
      assert.ok([400, 404].includes(r.status), `${p} -> ${r.status}`);
      assert.ok(!r.text.includes("TOP-SECRET-OUTSIDE"), `${p} leaked a file outside the site folder`);
    }
  });

  it("sends a weak ETag and answers conditional requests with 304", async () => {
    const first = await get("/assets/app.js");
    const etag = first.headers.etag;
    assert.match(etag, /^W\/"[\w-]{22}"$/);
    assert.equal((await get("/assets/app.js", { "If-None-Match": etag })).status, 304);
    assert.equal((await get("/assets/app.js", { "If-None-Match": `W/"nope", ${etag}` })).status, 304, "a list of ETags");
    assert.equal((await get("/assets/app.js", { "If-None-Match": etag.replace(/^W\//, "") })).status, 304, "strong form of the same tag");
    assert.equal((await get("/assets/app.js", { "If-None-Match": "*" })).status, 304);
    const other = await get("/assets/app.js", { "If-None-Match": 'W/"something-else"' });
    assert.equal(other.status, 200);
    assert.equal((await get("/assets/app.js", { "If-None-Match": etag })).buffer.length, 0);
  });

  it("compresses text with brotli or gzip when the browser accepts it, and never compresses images or tiny files", async () => {
    const plain = (await get("/assets/app.js", { "Accept-Encoding": "identity" })).buffer;
    const br = await get("/assets/app.js", { "Accept-Encoding": "gzip, deflate, br" });
    assert.equal(br.headers["content-encoding"], "br");
    assert.ok(br.buffer.length < plain.length / 2);
    assert.deepEqual(zlib.brotliDecompressSync(br.buffer), plain);
    const gz = await get("/assets/app.js", { "Accept-Encoding": "gzip" });
    assert.equal(gz.headers["content-encoding"], "gzip");
    assert.deepEqual(zlib.gunzipSync(gz.buffer), plain);
    const refusedBr = await get("/assets/app.js", { "Accept-Encoding": "br;q=0, gzip" });
    assert.equal(refusedBr.headers["content-encoding"], "gzip", "br;q=0 means the browser does not want brotli");
    assert.equal((await get("/assets/app.js", { "Accept-Encoding": "identity" })).headers["content-encoding"], undefined);
    assert.equal((await get("/assets/pic.webp", { "Accept-Encoding": "br" })).headers["content-encoding"], undefined);
    assert.equal((await get("/assets/small.js", { "Accept-Encoding": "br" })).headers["content-encoding"], undefined);
    assert.equal(br.headers.vary, "Accept-Encoding");
    assert.equal(Number(br.headers["content-length"]), br.buffer.length);
  });

  it("sets sensible cache lifetimes and content types", async () => {
    const img = await get("/assets/pic.webp");
    assert.equal(img.headers["content-type"], "image/webp");
    assert.equal(img.headers["cache-control"], "public, max-age=86400");
    assert.equal((await get("/assets/app.js")).headers["cache-control"], "no-cache", "scripts and styles are revalidated, so a deploy never mixes old code with new pages");
    assert.equal((await get("/assets/site.css")).headers["content-type"], "text/css; charset=utf-8");
    assert.equal((await get("/")).headers["cache-control"], "no-cache", "pages are revalidated, so an edited page shows at once");
    assert.equal((await get("/assets/app.js")).headers["x-content-type-options"], "nosniff");
  });

  it("robots.txt keeps private pages out of search results and the sitemap lists only public pages", async () => {
    const robots = (await get("/robots.txt")).text;
    for (const line of ["Disallow: /admin", "Disallow: /api/", "Disallow: /pesanan", "Disallow: /checkout", "Sitemap: https://contoh.test/sitemap.xml"]) assert.ok(robots.includes(line), line);
    const sitemap = (await get("/sitemap.xml")).text;
    assert.match(sitemap, /<loc>https:\/\/contoh\.test\/<\/loc>/);
    assert.match(sitemap, /<loc>https:\/\/contoh\.test\/faq<\/loc>/);
    assert.match(sitemap, /kebijakan\/privasi/);
    assert.ok(!/admin|checkout|pesanan|api/.test(sitemap), "private pages are not listed");
  });

  it("only GET and HEAD are accepted for pages", async () => {
    assert.equal((await raw(t.base, { method: "POST", path: "/", body: "x" })).status, 405);
    const head = await raw(t.base, { method: "HEAD", path: "/assets/app.js" });
    assert.equal(head.status, 200);
    assert.equal(head.buffer.length, 0);
  });
});

describe("origin check and rate limits", () => {
  let t;
  afterEach(() => t?.close());

  it("a browser request from another website is refused; same-origin and server-to-server requests are accepted", async () => {
    t = await boot({ gateway: false });
    const host = new URL(t.base).host;
    const send = (path, origin, body = "{}") => raw(t.base, { method: "POST", path, headers: { "Content-Type": "application/json", ...(origin ? { Origin: origin } : {}) }, body });
    for (const path of ["/api/cart/quote", "/api/orders", "/api/orders/lookup", "/api/admin/login"]) {
      for (const origin of ["http://evil.example", "https://evil.example", `http://evil.example:${new URL(t.base).port}`, "http://127.0.0.1:1", "null", "not a url"]) {
        const r = await send(path, origin);
        assert.equal(r.status, 403, `${path} from ${origin}`);
        assert.equal(JSON.parse(r.text).error.code, "bad_origin");
      }
      assert.notEqual((await send(path, `http://${host}`)).status, 403, `${path} same origin`);
      assert.notEqual((await send(path, undefined)).status, 403, `${path} without an Origin header`);
    }
  });

  it("ordering is rate limited per client address, and spoofing X-Forwarded-For does not help when no proxy is trusted", async () => {
    t = await boot({ gateway: false });
    const statuses = [];
    for (let i = 0; i < 14; i += 1) {
      const r = await raw(t.base, { method: "POST", path: "/api/orders", headers: { "Content-Type": "application/json", "X-Forwarded-For": `203.0.113.${i + 1}` }, body: "{}" });
      statuses.push(r.status);
      if (r.status === 429) assert.ok(Number(r.headers["retry-after"]) >= 1, "tells the client when to retry");
    }
    assert.deepEqual(statuses.slice(0, 12).every((s) => s === 400), true, "the first 12 are answered");
    assert.deepEqual(statuses.slice(12), [429, 429]);
  });

  it("behind a trusted proxy every client address has its own allowance", async () => {
    t = await boot({ gateway: false, overrides: { trustProxy: true } });
    const send = (ip) => raw(t.base, { method: "POST", path: "/api/orders", headers: { "Content-Type": "application/json", "X-Forwarded-For": ip }, body: "{}" });
    for (let i = 0; i < 12; i += 1) assert.equal((await send("198.51.100.7")).status, 400);
    assert.equal((await send("198.51.100.7")).status, 429);
    assert.equal((await send("198.51.100.8")).status, 400, "another visitor is unaffected");
  });

  it("admin sign-in is rate limited per address", async () => {
    t = await boot({ gateway: false });
    const c = t.client();
    const out = [];
    for (let i = 0; i < 14; i += 1) out.push((await c.login("nobody", "salah-salah-salah")).status);
    assert.equal(out.slice(0, 12).every((s) => s === 401), true);
    assert.deepEqual(out.slice(12), [429, 429]);
  });

  it("order look-up is limited so codes and phone numbers cannot be guessed in bulk", async () => {
    t = await boot({ gateway: false });
    const c = t.client();
    const out = [];
    for (let i = 0; i < 22; i += 1) out.push((await c.post("/api/orders/lookup", { code: `KG-261106-AAAA${i % 10}`, phone: "081234567890" })).status);
    assert.equal(out.slice(0, 20).every((s) => s === 404), true);
    assert.deepEqual(out.slice(20), [429, 429]);
  });
});

describe("order privacy", () => {
  let t;
  let c;
  beforeEach(async () => {
    t = await boot({ gateway: false });
    c = t.client();
  });
  afterEach(() => t.close());
  const place = async (extra = {}) => {
    const r = await c.post("/api/orders", orderBody([product(PEDAS)], { paymentMethod: "manual_transfer", ...extra }));
    assert.equal(r.status, 201, JSON.stringify(r.json));
    return r.json;
  };

  it("an unknown order and a wrong token look exactly the same, so codes cannot be probed", async () => {
    const a = await place();
    const wrongToken = await c.get(`/api/orders/${a.order.code}?t=${"x".repeat(24)}`);
    const unknown = await c.get(`/api/orders/KG-000000-ZZZZZ?t=${a.token}`);
    const noToken = await c.get(`/api/orders/${a.order.code}`);
    assert.equal(wrongToken.status, 404);
    assert.deepEqual(wrongToken.json, unknown.json);
    assert.deepEqual(noToken.json, unknown.json);
    const wrongPhone = await c.post("/api/orders/lookup", { code: a.order.code, phone: "081299998888" });
    const unknownCode = await c.post("/api/orders/lookup", { code: "KG-000000-ZZZZZ", phone: customer.phone });
    assert.equal(wrongPhone.status, 404);
    assert.deepEqual(wrongPhone.json, unknownCode.json);
  });

  it("the token works from a header or the query string, only in full, and one order's token never opens another", async () => {
    const a = await place();
    const b = await place();
    assert.equal((await c.get(`/api/orders/${a.order.code}`, { "X-Order-Token": a.token })).status, 200);
    assert.equal((await c.get(`/api/orders/${a.order.code}?t=${a.token}`)).status, 200);
    assert.equal((await c.get(`/api/orders/${a.order.code}?t=${a.token.slice(0, -1)}`)).status, 404, "a truncated token");
    assert.equal((await c.get(`/api/orders/${a.order.code}?t=${a.token.toUpperCase()}`)).status, 404, "tokens are case sensitive");
    assert.equal((await c.get(`/api/orders/${a.order.code}?t=${b.token}`)).status, 404, "the token of another order");
    assert.equal((await c.get(`/api/orders/${a.order.code.toLowerCase()}?t=${a.token}`)).status, 404);
  });

  it("tokens are long, random and different for every order", async () => {
    const tokens = new Set();
    for (let i = 0; i < 5; i += 1) tokens.add((await place()).token);
    assert.equal(tokens.size, 5);
    for (const token of tokens) assert.match(token, /^[A-Za-z0-9_-]{24}$/);
  });

  it("what a customer can see never includes the street address, e-mail or the full phone number", async () => {
    const a = await place();
    const view = (await c.get(`/api/orders/${a.order.code}?t=${a.token}`)).text;
    for (const secret of [address.line, customer.email, "081234567890", "6281234567890", "Mawar", "Gubeng", "60286"]) assert.ok(!view.includes(secret), `leaked ${secret}`);
    assert.ok(!view.includes("public_token") && !view.includes("idempotency"), "no internal fields");
    assert.match(view, /••••7890/, "only the last four digits, masked");
    assert.ok(!/admin_note|attention|gateway_order_id|qr_url|payment_events/.test(view), "no internal columns");
  });

  it("the look-up needs both the order code and the phone number used at checkout, in any format", async () => {
    const a = await place();
    for (const phone of ["0812 3456 7890", "+62 812-3456-7890", "6281234567890", "081234567890"]) {
      const r = await c.post("/api/orders/lookup", { code: a.order.code.toLowerCase(), phone });
      assert.equal(r.status, 200, phone);
      assert.equal(r.json.order.code, a.order.code);
    }
    assert.equal((await c.post("/api/orders/lookup", { code: a.order.code })).status, 400);
    assert.equal((await c.post("/api/orders/lookup", { phone: "081234567890" })).status, 400);
  });

  it("personal data typed by a customer is returned as data, with a JSON type and nosniff, never as markup", async () => {
    const xss = '<img src=x onerror="alert(1)"><script>alert(2)</script>';
    const a = await place({ customer: { ...customer, name: `Budi ${xss}` }, address: { ...address, line: `Jl. ${xss} 12345` } });
    const r = await c.get(`/api/orders/${a.order.code}?t=${a.token}`);
    assert.match(r.headers.get("content-type"), /^application\/json/);
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
    assert.equal(r.json.order.customer.name, `Budi ${xss}`, "stored exactly as typed (output encoding is the page's job)");
    assert.match(r.headers.get("content-security-policy"), /script-src 'self'/, "and inline scripts could not run anyway");
  });
});

describe("unexpected failures", () => {
  let t;
  beforeEach(async () => {
    t = await boot({ gateway: false });
  });
  afterEach(() => t.close());

  it("an internal error returns a generic message with a reference id: no stack, no internals, and the server carries on", async () => {
    const original = t.app.checkout.snapshot;
    t.app.checkout.snapshot = () => {
      throw new Error("boom: secret internal detail at /srv/app/server.js");
    };
    try {
      const r = await t.client().get("/api/store");
      assert.equal(r.status, 500);
      assert.equal(r.json.error.code, "server_error");
      assert.match(r.json.error.id, /^[0-9a-f]{8}$/);
      assert.ok(!/boom|secret internal|server\.js|\bat \S+:\d+|Error:/.test(r.text), "nothing internal is shown");
    } finally {
      t.app.checkout.snapshot = original;
    }
    assert.equal((await t.client().get("/api/store")).status, 200, "the next request works");
  });
});

describe("helpers", () => {
  it("parseCookies never throws, ignores junk, has no prototype and keeps the first of duplicate names", () => {
    const c = parseCookies("a=1; b=%E0%A4%A; c=%20x; a=2; =x; noequals; d=");
    assert.equal(c.a, "1");
    assert.equal(c.b, "%E0%A4%A");
    assert.equal(c.c, " x");
    assert.equal(c.d, "");
    assert.equal(Object.getPrototypeOf(c), null);
    assert.equal(parseCookies("constructor=1").constructor, "1");
    assert.deepEqual(Object.keys(parseCookies(undefined)), []);
  });

  it("etagMatches and pickEncoding follow the HTTP rules", () => {
    assert.equal(etagMatches('W/"a"', 'W/"a"'), true);
    assert.equal(etagMatches('"a"', 'W/"a"'), true);
    assert.equal(etagMatches('"x", W/"a"', 'W/"a"'), true);
    assert.equal(etagMatches("*", 'W/"a"'), true);
    assert.equal(etagMatches('"b"', 'W/"a"'), false);
    assert.equal(etagMatches(undefined, 'W/"a"'), false);
    assert.equal(pickEncoding("gzip, deflate, br"), "br");
    assert.equal(pickEncoding("gzip"), "gzip");
    assert.equal(pickEncoding("br;q=0, gzip;q=0.5"), "gzip");
    assert.equal(pickEncoding("identity"), null);
    assert.equal(pickEncoding(""), null);
    assert.equal(pickEncoding("*"), "br");
    assert.equal(pickEncoding("br;q=abc"), null, "a malformed q-value is treated as not acceptable");
  });

  it("security headers: strict CSP without inline scripts, no framing, HSTS only in production, no-store for the API", () => {
    const dev = securityHeaders({ production: false });
    const prod = securityHeaders({ production: true }, { api: true });
    assert.equal(dev["Strict-Transport-Security"], undefined);
    assert.match(prod["Strict-Transport-Security"], /max-age=31536000/);
    assert.equal(prod["Cache-Control"], "no-store");
    assert.equal(dev["Cache-Control"], undefined);
    const csp = dev["Content-Security-Policy"];
    assert.match(csp, /script-src 'self'(;|$)/, "scripts only from our own files");
    assert.ok(!/script-src[^;]*unsafe/.test(csp) && !/\*/.test(csp), "no unsafe-inline/eval for scripts, no wildcards");
    for (const part of ["default-src 'self'", "frame-ancestors 'none'", "object-src 'none'", "base-uri 'self'", "form-action 'self'"]) assert.ok(csp.includes(part), part);
    assert.equal(dev["X-Frame-Options"], "DENY");
    assert.equal(dev["X-Content-Type-Options"], "nosniff");
    assert.match(dev["Permissions-Policy"], /camera=\(\)/);
  });

  it("the admin session cookie is HttpOnly and SameSite=Strict, and in production is __Host- prefixed and Secure", () => {
    assert.equal(sessionCookieName(false), "kg_admin");
    assert.equal(sessionCookieName(true), "__Host-kg_admin");
    const header = cookie(sessionCookieName(true), "tok en", { maxAge: 100, secure: true });
    for (const part of ["HttpOnly", "SameSite=Strict", "Secure", "Path=/", "Max-Age=100"]) assert.ok(header.includes(part), part);
    assert.ok(!/Domain=/i.test(header), "a __Host- cookie must not have a Domain");
    assert.ok(header.startsWith("__Host-kg_admin=tok%20en"));
  });
});

describe("configuration guards", () => {
  it("defaults are safe: loopback only, no trusted proxy, sandbox gateway, no demo", () => {
    const cfg = loadConfig({});
    assert.equal(cfg.host, "127.0.0.1");
    assert.equal(cfg.trustProxy, false);
    assert.equal(cfg.production, false);
    assert.equal(cfg.demo, false);
    assert.equal(cfg.midtrans.environment, "sandbox");
    assert.equal(cfg.midtrans.baseUrl, "https://api.sandbox.midtrans.com");
    assert.equal(cfg.midtrans.serverKey, "");
    assert.equal(loadConfig({ MIDTRANS_ENV: "production" }).midtrans.baseUrl, "https://api.midtrans.com");
  });

  it("demo mode can never run in production", () => {
    assert.throws(() => loadConfig({ NODE_ENV: "production", DEMO: "1" }), /DEMO mode must never run/);
    assert.equal(loadConfig({ NODE_ENV: "development", DEMO: "1" }).demo, true);
  });

  it("a production server refuses to start with an unsafe or inconsistent configuration", () => {
    const base = { NODE_ENV: "production", PUBLIC_BASE_URL: "https://toko.contoh.test" };
    assert.deepEqual(productionProblems(loadConfig({})), [], "development has no production checks");
    assert.deepEqual(productionProblems(loadConfig(base)), []);
    assert.match(productionProblems(loadConfig({ NODE_ENV: "production" }))[0], /PUBLIC_BASE_URL/);
    assert.match(productionProblems(loadConfig({ ...base, PUBLIC_BASE_URL: "http://toko.contoh.test" }))[0], /https/);
    assert.match(productionProblems(loadConfig({ ...base, MIDTRANS_ENV: "production", MIDTRANS_SERVER_KEY: "SB-Mid-server-abc" }))[0], /sandbox key/);
    assert.match(productionProblems(loadConfig({ ...base, MIDTRANS_ENV: "sandbox", MIDTRANS_SERVER_KEY: "Mid-server-abc" }))[0], /production key/);
    assert.deepEqual(productionProblems(loadConfig({ ...base, MIDTRANS_ENV: "production", MIDTRANS_SERVER_KEY: "Mid-server-abc" })), []);
    assert.deepEqual(productionProblems(loadConfig({ ...base, MIDTRANS_ENV: "sandbox", MIDTRANS_SERVER_KEY: "SB-Mid-server-abc" })), []);
  });
});

// The pages the server renders: home, checkout, order status, FAQ, policies, 404, error, admin shell. Checks that templates
// resolve, the shop opens and closes the right content, honest placeholders appear until the owner fills things in, nothing
// private is indexed, the CSP is respected (no inline scripts), every internal link and image exists, and the official
// contact links are right.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { boot, raw } from "./helpers/harness.js";
import { setSettings } from "../server/lib/settings.js";

const WA = "https://wa.me/6285235794884";
const FAQ_QUESTIONS = [
  "Apa perbedaan Pedas Nampol dan Manis Ngegas?",
  "Bagaimana cara membeli produk?",
  "Bagaimana cara memilih bundling?",
  "Apakah bisa mencampur dua varian?",
  "Bagaimana cara pembayaran?",
  "Berapa biaya pengiriman?",
  "Bagaimana cara mengecek pesanan?",
  "Bagaimana cara menghubungi customer service?",
  "Bagaimana apabila pembayaran gagal?",
  "Bagaimana apabila produk mengalami kerusakan?",
];
const PAGES = ["/", "/faq/", "/checkout/", "/pesanan/", "/kebijakan/privasi", "/kebijakan/syarat-ketentuan", "/kebijakan/pengiriman", "/kebijakan/pengembalian", "/admin/"];
const textOf = (html) => html.replace(/<script[\s\S]*?<\/script>/g, "").replace(/<style[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ");

describe("pages when the shop is open", () => {
  let t;
  beforeEach(async () => {
    t = await boot({ gateway: false, overrides: { baseUrl: "https://contoh.test" } });
  });
  afterEach(() => t.close());
  const get = async (p) => {
    const r = await raw(t.base, { path: p });
    return { ...r, html: r.text };
  };

  it("every page renders with no template syntax left over, as HTML, with the security headers", async () => {
    for (const p of PAGES) {
      const r = await get(p);
      assert.equal(r.status, 200, p);
      assert.match(r.headers["content-type"], /^text\/html; charset=utf-8/, p);
      assert.ok(!/\{\{|<!--#include|\[\[error_id\]\]/.test(r.html), `${p} has unresolved template syntax`);
      assert.match(r.headers["content-security-policy"], /script-src 'self'/, p);
      assert.equal(r.headers["x-content-type-options"], "nosniff");
      assert.match(r.html, /<html lang="id">/, p);
      assert.match(r.html, /<title>[^<]+<\/title>/, p);
    }
  });

  it("no page needs an inline script or inline event handler (the policy forbids them)", async () => {
    for (const p of [...PAGES, "/tidak-ada", "/error-test"]) {
      const { html } = await get(p);
      const scripts = [...html.matchAll(/<script\b([^>]*)>/g)].map((m) => m[1]);
      for (const attrs of scripts) assert.ok(/\bsrc=/.test(attrs) || /application\/ld\+json/.test(attrs), `${p}: inline script (${attrs})`);
      assert.ok(!/\son(click|load|error|submit|change|input|focus|blur|mouseover)\s*=/i.test(html), `${p}: inline event handler`);
      assert.ok(!/javascript:/i.test(html), `${p}: javascript: URL`);
    }
  });

  it("every internal link and image points to something that exists", async () => {
    const seen = new Set();
    for (const p of PAGES) {
      const { html } = await get(p);
      for (const m of html.matchAll(/(?:href|src)="(\/[^"#?]*)(?:[?#][^"]*)?"/g)) seen.add(m[1]);
    }
    assert.ok(seen.size > 25, `found ${seen.size} internal references`);
    for (const target of seen) {
      if (target.startsWith("/api/")) continue;
      const r = await raw(t.base, { path: target });
      assert.ok(r.status === 200, `${target} -> ${r.status}`);
    }
  });

  it("only the four official links and the official WhatsApp number are used for outside destinations", async () => {
    const allowed = [/^https:\/\/s\.shopee\.co\.id\/5fpBb0Cww1$/, /^https:\/\/vt\.tiktok\.com\/ZSbyaGMgj\/\?page=Mall$/, /^https:\/\/www\.instagram\.com\/keripik\.goyang$/, /^https:\/\/tiktok\.com\/@keripik\.goyang1$/, /^https:\/\/wa\.me\/6285235794884(\?text=.*)?$/, /^https:\/\/schema\.org/, /^https:\/\/contoh\.test/, /^http:\/\/www\.w3\.org\//, /^https:\/\/www\.sitemaps\.org/];
    for (const p of PAGES) {
      const { html } = await get(p);
      for (const m of html.matchAll(/(?:href|src|content)="(https?:\/\/[^"]+)"/g)) assert.ok(allowed.some((re) => re.test(m[1])), `${p}: unexpected outside address ${m[1]}`);
    }
  });

  it("outside links open in a new tab safely", async () => {
    for (const p of PAGES) {
      const { html } = await get(p);
      for (const m of html.matchAll(/<a\b([^>]*\bhref="https?:\/\/[^"]*"[^>]*)>/g)) {
        if (/href="https:\/\/contoh\.test|schema\.org/.test(m[1])) continue;
        assert.ok(/target="_blank"/.test(m[1]) && /rel="noopener noreferrer"/.test(m[1]), `${p}: ${m[1].slice(0, 90)}`);
      }
    }
  });

  it("the floating WhatsApp button and the footer link are on every customer page, pointing at the official number", async () => {
    for (const p of [...PAGES.filter((x) => x !== "/admin/"), "/tidak-ada"]) {
      const { html } = await get(p);
      assert.match(html, new RegExp(`<a class="wa-float" href="${WA.replace(/[./]/g, "\\$&")}\\?text=[^"]+"`), `${p}: floating button`);
      assert.ok(html.includes(`href="${WA}?text=`), p);
      assert.match(textOf(html), /\+6285235794884/, `${p}: the number is visible`);
      assert.ok(!/24\/7|24 hours|layanan 24 ?jam|buka 24 ?jam|24 ?jam (nonstop|non-stop|sehari)|setiap saat/i.test(textOf(html)), `${p}: must not claim round-the-clock service`);
    }
  });

  it("private pages are not indexed, public ones have canonical, Open Graph and structured data", async () => {
    for (const p of ["/checkout/", "/pesanan/", "/admin/", "/tidak-ada"]) assert.match((await get(p)).html, /<meta name="robots" content="noindex/, p);
    const home = (await get("/")).html;
    assert.ok(!/name="robots"/.test(home), "the home page is indexable");
    assert.match(home, /<link rel="canonical" href="https:\/\/contoh\.test\/">/);
    assert.match(home, /<meta property="og:url" content="https:\/\/contoh\.test\/">/);
    assert.match(home, /<meta property="og:image" content="https:\/\/contoh\.test\/assets\/img\/og-image\.jpg">/);
    const faq = (await get("/faq/")).html;
    assert.match(faq, /<link rel="canonical" href="https:\/\/contoh\.test\/faq">/);
    const ld = JSON.parse(home.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
    assert.equal(ld["@graph"].filter((n) => n["@type"] === "Product").length, 2);
    assert.ok(ld["@graph"].every((n) => n["@type"] !== "Product" || n.offers), "with prices set and ordering open, each product has an offer");
    assert.deepEqual(ld["@graph"].find((n) => n["@type"] === "Product").offers.priceCurrency, "IDR");
  });

  it("the home page has its direct-order sections, the open state, and a working skip link", async () => {
    const { html } = await get("/");
    assert.match(html, /<body data-shop="open">/);
    for (const id of ["beranda", "beli", "produk", "produk-pedas", "produk-manis", "bundling", "tentang", "cara-goyang", "review", "faq", "kontak", "konten"]) assert.match(html, new RegExp(`id="${id}"`), id);
    assert.equal((html.match(/data-buy-panel="/g) ?? []).length, 2);
    assert.match(html, /<a class="skip-link" href="#konten">/);
    for (const label of ["Beli Sekarang", "Pilih Bundling"]) assert.ok(html.includes(label), label);
    assert.ok(!/role="tabpanel"/.test(html.replace(/<div class="reveal__item" role="tabpanel"/g, "")), "tab panels are not on elements that may not carry that role");
    assert.ok(!/<article class="reveal__item" role="tabpanel"/.test(html));
  });

  it("the FAQ has exactly the ten required questions, in order, with a WhatsApp option", async () => {
    const { html } = await get("/faq/");
    const found = [...html.matchAll(/<summary>([^<]+)<\/summary>/g)].map((m) => m[1]);
    assert.deepEqual(found, FAQ_QUESTIONS);
    assert.ok(html.includes(`${WA}?text=`));
    assert.match(textOf(html), /Tanya via WhatsApp/);
  });

  it("the checkout page is reachable and ships its noscript fallback; the order page does not leak the order token in a referrer", async () => {
    const checkout = (await get("/checkout/")).html;
    assert.match(checkout, /<noscript>[\s\S]*Aktifkan JavaScript/);
    assert.match(checkout, /id="checkout"/);
    const order = (await get("/pesanan/")).html;
    assert.match(order, /<meta name="referrer" content="same-origin">/);
    assert.equal((await get("/admin/")).headers["cache-control"], "no-cache");
  });

  it("sitemap lists the public pages and the policy pages, never private ones", async () => {
    const { html } = await get("/sitemap.xml");
    for (const url of ["/", "/faq", "/kebijakan/privasi", "/kebijakan/syarat-ketentuan", "/kebijakan/pengiriman", "/kebijakan/pengembalian"]) assert.ok(html.includes(`<loc>https://contoh.test${url}</loc>`), url);
    assert.ok(!/admin|checkout|pesanan/.test(html));
  });

  it("the 404 page is the branded one with a way to report a problem on WhatsApp", async () => {
    const r = await get("/tidak-ada-halaman-ini");
    assert.equal(r.status, 404);
    assert.equal(r.headers["cache-control"], "no-store");
    assert.match(r.html, /Halaman tidak ditemukan/);
    assert.ok(r.html.includes(`${WA}?text=${encodeURIComponent("Halo Keripik Goyang, saya mengalami masalah ketika menggunakan website. Mohon bantuannya.")}`));
  });

  it("an internal error shows the branded error page with a reference id, never a stack trace", async () => {
    const broken = await boot({ gateway: false, overrides: { contentDir: path.join(t.dir, "no-such-folder") } });
    try {
      const r = await raw(broken.base, { path: "/faq/" });
      assert.equal(r.status, 500);
      assert.match(r.text, /Terjadi kesalahan/);
      assert.match(r.text, /<code>[0-9a-f]{8}<\/code>/, "the reference id replaces the placeholder");
      assert.ok(!/ENOENT|no-such-folder|at .*\.js:\d+|Error:/.test(r.text), "no internals");
      assert.ok(r.text.includes(`${WA}?text=`), "support option on the error page");
    } finally {
      await broken.close();
    }
  });
});

describe("pages while the owner has not finished setting up", () => {
  let t;
  beforeEach(async () => {
    t = await boot({ gateway: false, open: false });
  });
  afterEach(() => t.close());
  const get = async (p) => (await raw(t.base, { path: p })).text;

  it("the home page shows the marketplace buttons and 'coming soon' notes, not a cart or invented prices", async () => {
    const html = await get("/");
    assert.match(html, /<body data-shop="closed">/);
    assert.match(html, /Pemesanan langsung di website segera dibuka/);
    const ld = JSON.parse(html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
    assert.ok(ld["@graph"].every((n) => !n.offers), "no offers (and so no prices) in the structured data");
    assert.ok(!/Rp\s?\d/.test(textOf(html)), "no price appears anywhere on the page");
  });

  it("the checkout page says plainly that direct ordering is not open and offers the alternatives", async () => {
    const html = await get("/checkout/");
    assert.match(html, /<body[^>]*data-shop="closed"/);
    assert.match(html, /Pemesanan langsung belum dibuka/);
    assert.ok(html.includes("https://s.shopee.co.id/5fpBb0Cww1") && html.includes("https://vt.tiktok.com/ZSbyaGMgj/?page=Mall"));
  });

  it("policy pages are marked as drafts and show a visible mark wherever the owner has not filled something in", async () => {
    for (const p of ["/kebijakan/privasi", "/kebijakan/syarat-ketentuan", "/kebijakan/pengiriman", "/kebijakan/pengembalian", "/faq/"]) {
      const html = await get(p);
      assert.match(html, /class="draft-banner"/, `${p}: draft banner`);
      assert.match(html, /<mark class="todo">\[belum diisi pemilik\]<\/mark>/, `${p}: a placeholder is visible`);
    }
    assert.match(await get("/kebijakan/privasi"), /UU PDP|Perlindungan Data Pribadi|Pelindungan Data Pribadi/);
  });

  it("once the owner fills the values in and approves, the banner goes and the real text appears (escaped)", async () => {
    setSettings(t.db, {
      legal_name: "CV Uji Coba", address: "Jl. Uji No. 1", email: "halo@contoh.test", business_hours: "Senin-Jumat 09.00-17.00", shipping_origin: "Surabaya", processing_time: "1-2 hari kerja",
      return_window_days: 3, damage_report_hours: 24, refund_policy: "Refund <b>penuh</b> & cepat.", return_conditions: "Kemasan utuh.", data_retention: "Dua tahun.", policies_approved: true, policies_updated: "6 November 2026",
    });
    const returns = await get("/kebijakan/pengembalian");
    assert.ok(!/draft-banner/.test(returns));
    assert.ok(!/belum diisi pemilik/.test(returns));
    assert.ok(returns.includes("Refund &lt;b&gt;penuh&lt;/b&gt; &amp; cepat."), "the owner's text is escaped, never trusted as HTML");
    assert.ok(!returns.includes("<b>penuh</b>"));
    const privacy = await get("/kebijakan/privasi");
    for (const v of ["CV Uji Coba", "Jl. Uji No. 1", "halo@contoh.test", "Dua tahun.", "6 November 2026"]) assert.ok(privacy.includes(v), v);
    assert.match(await get("/faq/"), /dalam 24 jam setelah paket diterima/);
  });

  it("without a configured address (PUBLIC_BASE_URL) no canonical or Open Graph address tags are written", async () => {
    const html = await get("/");
    assert.ok(!/rel="canonical"|og:url|og:image/.test(html));
  });

  it("the owner's business details in the footer are escaped", async () => {
    setSettings(t.db, { address: '<script>alert(1)</script> & "Jl. X"', email: "a@b.co" });
    const html = await get("/");
    assert.ok(!html.includes("<script>alert(1)</script>"));
    assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;Jl. X&quot;"));
  });
});

describe("assets", () => {
  it("the stylesheets and scripts that pages reference all exist and the shop script has no syntax errors", async () => {
    const t = await boot({ gateway: false });
    try {
      for (const p of ["/assets/css/styles.css", "/assets/css/shop.css", "/assets/css/pages.css", "/assets/css/admin.css", "/assets/js/main.js", "/assets/js/shop.js", "/assets/js/checkout.js", "/assets/js/order.js", "/assets/js/admin.js"]) {
        const r = await raw(t.base, { path: p });
        assert.equal(r.status, 200, p);
        assert.ok(r.buffer.length > 500, p);
        assert.ok(!r.buffer.slice(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), `${p} starts with a byte-order mark`);
      }
      const publicDir = path.join(t.cfg.publicDir, "assets", "js");
      for (const f of fs.readdirSync(publicDir).filter((n) => n.endsWith(".js"))) new Function(fs.readFileSync(path.join(publicDir, f), "utf8")); // parses
    } finally {
      await t.close();
    }
  });
});

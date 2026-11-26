// Page templates. HTML pages in public/ may contain
//   <!--#include name-->   a shared partial from public/partials/name.html (header, footer, ...)
//   {{key}}                 an HTML-escaped value
//   {{{key}}}               a raw HTML value (only ever built here, from escaped parts)
// This keeps one header and one footer for every page and puts the owner's settings (WhatsApp, business identity,
// enabled payment methods) into the pages without hard-coding them.
import fs from "node:fs";
import path from "node:path";
import { escapeHtml } from "./validate.js";
import { getSettings } from "./settings.js";
import { loadCatalog, publicCatalog } from "./catalog.js";
import { computeReadiness } from "./readiness.js";
import { methodStatus } from "./payments/methods.js";
import { whatsappLinks } from "./wa.js";

const MISSING = '<mark class="todo">[belum diisi pemilik]</mark>';

export function createTemplates(app) {
  const { cfg, db } = app;
  const fileCache = new Map();

  function readCached(file) {
    const stat = fs.statSync(file);
    const cached = fileCache.get(file);
    if (cached && cached.mtime === stat.mtimeMs) return cached.text;
    const text = fs.readFileSync(file, "utf8");
    fileCache.set(file, { mtime: stat.mtimeMs, text });
    return text;
  }
  const partial = (name) => (/^[a-z0-9-]+$/.test(name) ? readCached(path.join(cfg.publicDir, "partials", `${name}.html`)) : "");

  /** Variables available to every page. */
  function baseVars(pathname) {
    const settings = getSettings(db);
    const catalog = loadCatalog(db);
    // Whether direct ordering is open is decided here, on the server, so the right content is in the first paint.
    const shopState = computeReadiness(db, cfg, settings, catalog).orderingOpen ? "open" : "closed";
    const wa = whatsappLinks(settings.whatsapp);
    const methods = methodStatus(cfg, settings).filter((m) => m.usable).map((m) => m.label);
    const storeName = settings.store_name;
    const business = [settings.legal_name && settings.legal_name !== storeName ? settings.legal_name : null, settings.address, settings.email, settings.phone ? `Telp. +${settings.phone}` : null, settings.business_hours].filter(Boolean);
    return {
      settings,
      text: {
        shop_state: shopState,
        store_name: storeName,
        year: String(new Date().getFullYear()),
        wa_number: `+${settings.whatsapp}`,
        wa_link: wa.general,
        wa_website_link: wa.website,
        base_url: cfg.baseUrl || "",
        nav_base: pathname === "/" ? "" : "/",
        // On the home page the FAQ link scrolls to the short FAQ there; everywhere else it opens the full page.
        faq_href: pathname === "/" ? "#faq" : "/faq/",
        shopee_url: settings.shopee_url,
        tiktokshop_url: settings.tiktokshop_url,
        instagram_url: cfg.links.instagram,
        tiktok_url: cfg.links.tiktok,
        canonical: cfg.baseUrl ? `${cfg.baseUrl}${pathname === "/" ? "/" : pathname}` : "",
      },
      raw: {
        payments_sentence: methods.length ? `Metode pembayaran yang tersedia saat ini: ${methods.map(escapeHtml).join(", ")}.` : "Metode pembayaran akan ditampilkan di halaman checkout begitu pemesanan langsung dibuka.",
        // Address-based tags need the real domain, so they appear only when PUBLIC_BASE_URL is set.
        seo_tags: cfg.baseUrl
          ? [
              `<link rel="canonical" href="${escapeHtml(`${cfg.baseUrl}${pathname === "/" ? "/" : pathname}`)}">`,
              `<meta property="og:url" content="${escapeHtml(`${cfg.baseUrl}${pathname === "/" ? "/" : pathname}`)}">`,
              `<meta property="og:image" content="${escapeHtml(`${cfg.baseUrl}/assets/img/og-image.jpg`)}">`,
              `<meta name="twitter:image" content="${escapeHtml(`${cfg.baseUrl}/assets/img/og-image.jpg`)}">`,
            ].join("\n")
          : "",
        demo_banner: cfg.demo ? '<div class="demo-banner" role="status"><strong>MODE DEMO</strong> · harga, stok, dan pembayaran di sini hanyalah contoh. Tidak ada uang atau pesanan nyata.</div>' : "",
        footer_business: business.length ? `<p class="footer__business">${business.map(escapeHtml).join("<br>")}</p>` : "",
        footer_payments: methods.length ? `<p class="footer__payments"><span>Pembayaran:</span> ${methods.map(escapeHtml).join(" · ")}</p>` : "",
        footer_certifications: settings.certifications ? `<p class="footer__certs">${escapeHtml(settings.certifications).replace(/\n/g, "<br>")}</p>` : "",
        draft_banner: settings.policies_approved ? "" : '<div class="draft-banner" role="note"><strong>Draf.</strong> Halaman kebijakan ini masih ditinjau oleh pemilik dan dapat berubah. Hubungi kami lewat WhatsApp jika ada pertanyaan.</div>',
        jsonld: jsonLd(settings, cfg, catalog),
      },
    };
  }

  function jsonLd(settings, config, catalog) {
    const org = {
      "@type": "Organization",
      "@id": "#brand",
      name: settings.store_name,
      slogan: "Goyang Keripiknya, Nampol Rasanya!",
      sameAs: [config.links.instagram, config.links.tiktok],
      contactPoint: [{ "@type": "ContactPoint", contactType: "customer service", telephone: `+${settings.whatsapp}`, availableLanguage: "id" }],
    };
    const graph = [org];
    // Offers only when a real price exists and the product can be bought. Nothing is invented.
    for (const p of publicCatalog(catalog).products) {
      const node = { "@type": "Product", name: `${settings.store_name} ${p.name}`, description: p.description, brand: { "@id": "#brand" }, weight: { "@type": "QuantitativeValue", value: p.weightG, unitCode: "GRM" } };
      if (config.baseUrl && p.image) node.image = `${config.baseUrl}${p.image}`;
      if (p.price != null && settings.ordering_enabled) {
        node.offers = { "@type": "Offer", priceCurrency: "IDR", price: String(p.price), availability: p.stock === "out" ? "https://schema.org/OutOfStock" : "https://schema.org/InStock" };
        if (config.baseUrl) node.offers.url = `${config.baseUrl}/#produk`;
      }
      graph.push(node);
    }
    return `<script type="application/ld+json">${JSON.stringify({ "@context": "https://schema.org", "@graph": graph }).replace(/</g, "\\u003c")}</script>`;
  }

  function render(html, vars, extra = {}) {
    let out = html;
    for (let i = 0; i < 3; i += 1) out = out.replace(/<!--#include ([a-z0-9-]+)-->/g, (_, name) => partial(name));
    const raw = { ...vars.raw, ...(extra.raw ?? {}) };
    const text = { ...vars.text, ...(extra.text ?? {}) };
    out = out.replace(/\{\{\{(\w+)\}\}\}/g, (_, k) => raw[k] ?? "");
    out = out.replace(/\{\{(\w+)\}\}/g, (_, k) => escapeHtml(text[k] ?? ""));
    return out;
  }

  /** A full HTML page from a static file in public/. */
  function renderFile(file, pathname) {
    return render(readCached(file), baseVars(pathname));
  }

  /** A policy or content page: the shared layout around a content fragment from server/content/. */
  function renderContent(slug, pathname, meta) {
    const fragmentFile = path.join(cfg.contentDir, `${slug}.html`);
    const vars = baseVars(pathname);
    const s = vars.settings;
    const val = (v) => (v === null || v === undefined || v === "" ? MISSING : escapeHtml(v));
    const policyRaw = {
      legal_name: val(s.legal_name || s.store_name),
      address: val(s.address),
      email: val(s.email),
      whatsapp_display: escapeHtml(`+${s.whatsapp}`),
      business_hours: val(s.business_hours),
      shipping_origin: val(s.shipping_origin),
      processing_time: val(s.processing_time),
      return_window_days: val(s.return_window_days),
      damage_report_hours: val(s.damage_report_hours),
      refund_policy: s.refund_policy ? escapeHtml(s.refund_policy).replace(/\n/g, "<br>") : MISSING,
      return_conditions: s.return_conditions ? escapeHtml(s.return_conditions).replace(/\n/g, "<br>") : MISSING,
      data_retention: s.data_retention ? escapeHtml(s.data_retention).replace(/\n/g, "<br>") : MISSING,
      store_name: val(s.store_name),
      shopee_url: escapeHtml(s.shopee_url ?? ""),
      updated: val(s.policies_updated),
      methods: escapeHtml(methodStatus(cfg, s).filter((m) => m.usable).map((m) => m.label).join(", ") || "belum ada metode pembayaran yang aktif"),
      free_shipping: s.free_shipping_min ? `Gratis ongkir untuk belanja mulai Rp ${s.free_shipping_min.toLocaleString("id-ID")}.` : "",
    };
    const content = render(readCached(fragmentFile), vars, { raw: policyRaw });
    return render(readCached(path.join(cfg.publicDir, "partials", "layout.html")), vars, { text: { title: meta.title, description: meta.description }, raw: { content, page_class: meta.pageClass ?? "page--text" } });
  }

  return { renderFile, renderContent, baseVars, render };
}

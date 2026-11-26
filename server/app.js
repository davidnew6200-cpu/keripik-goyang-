// The HTTP server: routes the API, serves the pages and static files, turns errors into clean JSON.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { Router, readBody, parseCookies, clientIp, createRateLimiter, sendJson, sendBuffer, sendStatic, resolveFile, contentTypeFor, securityHeaders } from "./lib/http.js";
import { ApiError, badRequest } from "./lib/errors.js";
import { createTemplates } from "./lib/templates.js";
import { registerPublic } from "./routes/public.js";
import { registerAdmin } from "./routes/admin.js";
import { registerDemo } from "./routes/demo.js";

const POLICY_PAGES = {
  faq: { file: "faq", title: "Pertanyaan Umum", description: "Jawaban atas pertanyaan yang sering diajukan tentang produk, bundling, pembayaran, pengiriman, dan pesanan Keripik Goyang.", pageClass: "page--faq faq-page" },
  "kebijakan/privasi": { file: "privacy", title: "Kebijakan Privasi", description: "Bagaimana Keripik Goyang mengumpulkan, memakai, dan melindungi data pribadi Anda." },
  "kebijakan/syarat-ketentuan": { file: "terms", title: "Syarat dan Ketentuan", description: "Syarat dan ketentuan berbelanja langsung di situs Keripik Goyang." },
  "kebijakan/pengiriman": { file: "shipping", title: "Kebijakan Pengiriman", description: "Informasi pengiriman, biaya, dan estimasi untuk pesanan Keripik Goyang." },
  "kebijakan/pengembalian": { file: "returns", title: "Kebijakan Pengembalian dan Refund", description: "Cara mengajukan pengembalian atau komplain untuk pesanan Keripik Goyang." },
};

/** Builds the request handler (req, res) used by the Node.js server below and by the Vercel function (api/index.js). */
export function createRequestHandler(app) {
  const { cfg, log } = app;
  app.limiter = createRateLimiter();
  const router = new Router();
  app.router = router; // exposed so tests can check that every admin route is protected
  registerPublic(router, app);
  registerAdmin(router, app);
  if (cfg.demo) registerDemo(router, app);
  const templates = createTemplates(app);

  function makeCtx(req, res, url) {
    return {
      req, res, url, app,
      method: req.method,
      params: {},
      query: Object.fromEntries(url.searchParams),
      ip: clientIp(req, cfg.trustProxy),
      cookies: parseCookies(req.headers.cookie),
      hasBody: Number(req.headers["content-length"] || 0) > 0 || Boolean(req.headers["transfer-encoding"]),
      _raw: null,
      async raw({ limit = 64 * 1024 } = {}) {
        if (this._raw === null) this._raw = (await readBody(req, limit)).toString("utf8");
        return this._raw;
      },
      async json({ limit } = {}) {
        const text = await this.raw({ limit });
        if (!text) throw badRequest("empty_body", "Isi permintaan kosong.");
        try {
          return JSON.parse(text);
        } catch {
          throw badRequest("invalid_json", "Format JSON tidak valid.");
        }
      },
      reply(payload, status = 200, headers = {}) {
        sendJson(res, cfg, status, payload, headers);
      },
      sendBuffer(status, buffer, type, extra = {}) {
        sendBuffer(res, cfg, status, buffer, type, extra);
      },
    };
  }

  async function handleApi(ctx) {
    const { req, res } = ctx;
    // Same-origin only: a browser request from another website is refused (the Midtrans webhook sends no Origin header).
    if (!["GET", "HEAD"].includes(ctx.method) && req.headers.origin) {
      let originHost = null;
      try {
        originHost = new URL(req.headers.origin).host;
      } catch {
        /* invalid */
      }
      if (originHost !== req.headers.host) throw new ApiError(403, "bad_origin", "Permintaan dari alamat lain tidak diizinkan.");
    }
    const { route, params, pathMatched } = router.match(ctx.method, ctx.url.pathname);
    if (!route) {
      if (pathMatched) throw new ApiError(405, "method_not_allowed", "Metode tidak diizinkan.");
      throw new ApiError(404, "not_found", "Alamat tidak ditemukan.");
    }
    ctx.params = params;
    if (route.options.before) await route.options.before(ctx);
    const result = await route.handler(ctx);
    if (res.headersSent || result === undefined) return;
    if (typeof result.status === "number") {
      const { status, ...payload } = result;
      return ctx.reply(payload, status);
    }
    ctx.reply(result);
  }

  const sendHtml = (ctx, status, html) => {
    const body = Buffer.from(html);
    if (status !== 200) {
      ctx.res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Content-Length": body.length, ...securityHeaders(cfg), "Cache-Control": "no-store" });
      return ctx.res.end(ctx.method === "HEAD" ? undefined : body);
    }
    sendStatic(ctx.req, ctx.res, cfg, { body, contentType: "text/html; charset=utf-8", key: `html|${ctx.url.pathname}|${crypto.createHash("sha1").update(body).digest("hex")}`, ext: ".html", cacheControl: "no-cache" });
  };

  function notFoundPage(ctx) {
    const file = path.join(cfg.publicDir, "404.html");
    const html = fs.existsSync(file) ? templates.renderFile(file, "/404") : "<h1>404</h1><p>Halaman tidak ditemukan.</p>";
    sendHtml(ctx, 404, html);
  }

  async function handlePage(ctx) {
    if (!["GET", "HEAD"].includes(ctx.method)) throw new ApiError(405, "method_not_allowed", "Metode tidak diizinkan.");
    let pathname = ctx.url.pathname;
    if (pathname.length > 1 && pathname.endsWith("/")) pathname = pathname.slice(0, -1);
    const trimmed = pathname.replace(/^\/+/, "");

    if (POLICY_PAGES[trimmed]) {
      const meta = POLICY_PAGES[trimmed];
      return sendHtml(ctx, 200, templates.renderContent(meta.file, `/${trimmed}`, meta));
    }
    if (pathname === "/robots.txt") {
      const body = `User-agent: *\nDisallow: /admin\nDisallow: /api/\nDisallow: /pesanan\nDisallow: /checkout\n${cfg.baseUrl ? `Sitemap: ${cfg.baseUrl}/sitemap.xml\n` : ""}`;
      return sendStatic(ctx.req, ctx.res, cfg, { body: Buffer.from(body), contentType: "text/plain; charset=utf-8", key: `robots|${body}`, ext: ".txt", cacheControl: "public, max-age=3600" });
    }
    if (pathname === "/sitemap.xml" && cfg.baseUrl) {
      const urls = ["/", ...Object.keys(POLICY_PAGES).map((p) => `/${p}`)];
      const body = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map((u) => `  <url><loc>${cfg.baseUrl}${u}</loc></url>`).join("\n")}\n</urlset>\n`;
      return sendStatic(ctx.req, ctx.res, cfg, { body: Buffer.from(body), contentType: "application/xml; charset=utf-8", key: `sitemap|${body}`, ext: ".xml", cacheControl: "public, max-age=3600" });
    }

    const file = resolveFile(cfg.publicDir, pathname === "" ? "/" : pathname);
    const rel = file ? path.relative(cfg.publicDir, file).split(path.sep) : [];
    if (!file || rel[0] === "partials" || /\.(md|map)$/i.test(file)) return notFoundPage(ctx);
    const ext = path.extname(file).toLowerCase();
    if (ext === ".html") return sendHtml(ctx, 200, templates.renderFile(file, pathname === "" ? "/" : pathname));

    const stat = fs.statSync(file);
    // Pictures and fonts are cached for a day. Scripts, styles and data are revalidated on every load (a cheap 304 when
    // unchanged), so a new deploy can never leave visitors running old code against new pages.
    const longLived = [".webp", ".png", ".jpg", ".jpeg", ".woff2", ".ico", ".svg"].includes(ext);
    sendStatic(ctx.req, ctx.res, cfg, { body: fs.readFileSync(file), contentType: contentTypeFor(file), key: `${file}|${stat.mtimeMs}|${stat.size}`, ext, cacheControl: longLived ? "public, max-age=86400" : "no-cache" });
  }

  function sendError(ctx, error) {
    const { res } = ctx;
    if (res.headersSent) {
      res.destroy();
      return;
    }
    const isApi = ctx.url.pathname.startsWith("/api/");
    if (error instanceof ApiError) {
      const headers = error.status === 429 ? { "Retry-After": String(error.details?.retryAfterSeconds ?? 60) } : {};
      if (isApi) return sendJson(res, cfg, error.status, { error: { code: error.code, message: error.message, details: error.details } }, headers);
      return sendHtml(ctx, error.status, `<h1>${error.status}</h1><p>${error.message.replace(/</g, "&lt;")}</p>`);
    }
    const id = crypto.randomBytes(4).toString("hex");
    log.error("unhandled error", { id, path: ctx.url.pathname, method: ctx.method, err: error });
    if (isApi) return sendJson(res, cfg, 500, { error: { code: "server_error", message: "Terjadi kesalahan di server. Silakan coba lagi, atau hubungi kami lewat WhatsApp.", id } });
    const errorPage = path.join(cfg.publicDir, "error.html");
    return sendHtml(ctx, 500, fs.existsSync(errorPage) ? templates.renderFile(errorPage, "/error").replace("[[error_id]]", id) : "<h1>500</h1><p>Terjadi kesalahan.</p>");
  }

  async function handle(req, res) {
    // Only origin-form targets ("/path?query") are served; "*", absolute URLs and anything else are refused.
    let url = null;
    if (typeof req.url === "string" && req.url.startsWith("/")) {
      try {
        url = new URL(`http://localhost${req.url}`);
      } catch {
        /* refused below */
      }
    }
    if (!url) {
      res.writeHead(400, { "Content-Length": 0, ...securityHeaders(cfg) });
      return res.end();
    }
    const ctx = makeCtx(req, res, url);
    const started = Date.now();
    try {
      if (url.pathname.startsWith("/api/")) await handleApi(ctx);
      else await handlePage(ctx);
    } catch (error) {
      sendError(ctx, error);
    } finally {
      // The path only: query strings can carry an order token and are never logged.
      if (url.pathname.startsWith("/api/")) log.info("request", { method: req.method, path: url.pathname, status: res.statusCode, ms: Date.now() - started });
    }
  }

  return function requestHandler(req, res) {
    // Last resort: nothing a visitor sends may take the whole process down as an unhandled rejection.
    return handle(req, res).catch((error) => {
      log.error("request handler failed", { err: error });
      try {
        if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8", ...securityHeaders(cfg) });
        res.end();
      } catch {
        res.destroy();
      }
    });
  };
}

/** The shop as a plain Node.js HTTP server (npm start, the demo and the tests). */
export function createServer(app) {
  const server = http.createServer(createRequestHandler(app));
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  server.keepAliveTimeout = 5_000;
  return server;
}

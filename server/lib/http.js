// A small HTTP toolkit on Node's built-in server: routing, body reading, cookies, security headers, rate limiting,
// and static files with caching and compression. No framework, no dependencies.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { ApiError, tooMany } from "./errors.js";

/* ------------------------------------------------------------------ routing */
export class Router {
  constructor() {
    this.routes = [];
  }
  add(method, pattern, handler, options = {}) {
    const keys = [];
    const regex = new RegExp(
      `^${pattern
        .split("/")
        .map((seg) => (seg.startsWith(":") ? (keys.push(seg.slice(1)), "([^/]+)") : seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
        .join("/")}/?$`,
    );
    this.routes.push({ method, pattern, regex, keys, handler, options });
    return this;
  }
  get(p, h, o) { return this.add("GET", p, h, o); }
  post(p, h, o) { return this.add("POST", p, h, o); }
  put(p, h, o) { return this.add("PUT", p, h, o); }
  delete(p, h, o) { return this.add("DELETE", p, h, o); }
  match(method, pathname) {
    let pathMatched = false;
    for (const r of this.routes) {
      const m = r.regex.exec(pathname);
      if (!m) continue;
      pathMatched = true;
      if (r.method !== method && !(method === "HEAD" && r.method === "GET")) continue;
      const params = {};
      r.keys.forEach((k, i) => {
        try {
          params[k] = decodeURIComponent(m[i + 1]);
        } catch {
          throw new ApiError(400, "invalid_path", "Alamat tidak valid."); // e.g. a stray "%" that is not a valid escape
        }
      });
      return { route: r, params };
    }
    return { route: null, pathMatched };
  }
}

/* ------------------------------------------------------------------ requests */
export async function readBody(req, limit) {
  const declared = Number(req.headers["content-length"] || 0);
  if (declared > limit) throw new ApiError(413, "payload_too_large", "Data yang dikirim terlalu besar.");
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new ApiError(413, "payload_too_large", "Data yang dikirim terlalu besar.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Cookie header -> { name: value }. Never throws: a visitor controls this header, and a bad value must not cost us a request. */
export function parseCookies(header) {
  const out = Object.create(null);
  for (const part of String(header || "").split(";")) {
    const i = part.indexOf("=");
    if (i <= 0) continue;
    const name = part.slice(0, i).trim();
    if (name in out) continue; // browsers list the most specific cookie first
    const raw = part.slice(i + 1).trim();
    try {
      out[name] = decodeURIComponent(raw);
    } catch {
      out[name] = raw; // a malformed value simply will not match anything
    }
  }
  return out;
}

export function cookie(name, value, { maxAge, secure, httpOnly = true, sameSite = "Strict", path: p = "/" } = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${p}`, `SameSite=${sameSite}`];
  if (httpOnly) parts.push("HttpOnly");
  if (secure) parts.push("Secure");
  if (maxAge !== undefined) parts.push(`Max-Age=${maxAge}`);
  return parts.join("; ");
}

export function clientIp(req, trustProxy) {
  if (trustProxy) {
    const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
    if (forwarded) return forwarded;
  }
  return req.socket.remoteAddress || "unknown";
}

/* ------------------------------------------------------------------ rate limiting */
export function createRateLimiter() {
  const buckets = new Map();
  const timer = setInterval(() => {
    const t = Date.now();
    for (const [k, v] of buckets) if (v.resetAt <= t) buckets.delete(k);
  }, 60_000);
  timer.unref();
  return {
    /** Counts one hit; throws a 429 ApiError when the key has used up its allowance. */
    hit(key, { max, windowMs }) {
      const t = Date.now();
      let b = buckets.get(key);
      if (!b || b.resetAt <= t) {
        b = { count: 0, resetAt: t + windowMs };
        buckets.set(key, b);
      }
      b.count += 1;
      if (b.count > max) throw tooMany(Math.max(1, Math.ceil((b.resetAt - t) / 1000)));
    },
    reset(key) {
      buckets.delete(key);
    },
    clear() {
      buckets.clear();
    },
  };
}

/* ------------------------------------------------------------------ responses */
export function securityHeaders(cfg, { api = false } = {}) {
  const h = {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "X-Frame-Options": "DENY",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
    "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'",
  };
  if (cfg.production) h["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains";
  if (api) h["Cache-Control"] = "no-store";
  return h;
}

export function sendJson(res, cfg, status, payload, extra = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body), ...securityHeaders(cfg, { api: true }), ...extra });
  res.end(body);
}

export function sendBuffer(res, cfg, status, buffer, contentType, extra = {}) {
  res.writeHead(status, { "Content-Type": contentType, "Content-Length": buffer.length, ...securityHeaders(cfg, { api: true }), ...extra });
  res.end(buffer);
}

/* ------------------------------------------------------------------ static files */
const TYPES = {
  ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml", ".txt": "text/plain; charset=utf-8", ".xml": "application/xml; charset=utf-8",
  ".webp": "image/webp", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".ico": "image/x-icon", ".woff2": "font/woff2", ".webmanifest": "application/manifest+json",
};
const COMPRESSIBLE = new Set([".html", ".css", ".js", ".mjs", ".json", ".svg", ".txt", ".xml", ".webmanifest"]);
const compressedCache = new Map();

export const contentTypeFor = (file) => TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream";

/** Does an If-None-Match header (a list, possibly with W/ prefixes, or *) match this ETag? */
export function etagMatches(header, etag) {
  if (!header) return false;
  if (String(header).trim() === "*") return true;
  const bare = (v) => v.trim().replace(/^W\//, "");
  return String(header).split(",").some((v) => bare(v) === bare(etag));
}

/** The best encoding the browser accepts (brotli, then gzip), honouring q=0 as "not acceptable". */
export function pickEncoding(header) {
  const accepted = new Map();
  for (const part of String(header || "").split(",")) {
    const [name, ...params] = part.trim().toLowerCase().split(";");
    if (!name) continue;
    const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    accepted.set(name, q ? Number(q.slice(2)) : 1);
  }
  const ok = (name) => (accepted.get(name) ?? accepted.get("*") ?? 0) > 0;
  return ok("br") ? "br" : ok("gzip") ? "gzip" : null;
}

/** Sends bytes with ETag, 304 support and brotli/gzip for text. `key` identifies the content for the caches. */
export function sendStatic(req, res, cfg, { body, contentType, key, ext, cacheControl }) {
  // Weak, because the same content is served in several encodings (identity, gzip, brotli).
  const etag = `W/"${crypto.createHash("sha1").update(key).digest("base64url").slice(0, 22)}"`;
  const headers = { "Content-Type": contentType, ETag: etag, "Cache-Control": cacheControl, Vary: "Accept-Encoding", ...securityHeaders(cfg) };
  if (etagMatches(req.headers["if-none-match"], etag)) {
    res.writeHead(304, headers);
    return res.end();
  }
  let payload = body;
  if (COMPRESSIBLE.has(ext) && body.length > 512) {
    const encoding = pickEncoding(req.headers["accept-encoding"]);
    if (encoding) {
      const cacheKey = `${key}|${encoding}`;
      let packed = compressedCache.get(cacheKey);
      if (!packed) {
        packed = encoding === "br" ? zlib.brotliCompressSync(body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 6 } }) : zlib.gzipSync(body, { level: 9 });
        if (compressedCache.size > 400) compressedCache.clear();
        compressedCache.set(cacheKey, packed);
      }
      payload = packed;
      headers["Content-Encoding"] = encoding;
    }
  }
  headers["Content-Length"] = payload.length;
  res.writeHead(200, headers);
  if (req.method === "HEAD") return res.end();
  res.end(payload);
}

/** Resolves a URL path to a file inside root, or null. Blocks traversal and dotfiles. */
export function resolveFile(root, pathname) {
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (rel.includes("\0")) return null;
  const candidate = path.normalize(path.join(root, rel));
  const inside = path.relative(root, candidate);
  if (inside.startsWith("..") || path.isAbsolute(inside)) return null;
  // Hidden files and folders (.env, .git, ...) are never served. Only the part below the site folder counts, so the
  // site itself may live in a folder whose own path contains a dot-directory.
  if (inside.split(path.sep).some((part) => part.startsWith("."))) return null;
  const tryFiles = path.extname(candidate) ? [candidate] : [path.join(candidate, "index.html"), `${candidate}.html`];
  for (const f of tryFiles) {
    try {
      if (fs.statSync(f).isFile()) return f;
    } catch {
      /* next */
    }
  }
  return null;
}

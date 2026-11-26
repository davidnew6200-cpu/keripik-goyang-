// Vercel entry point. Every request that is not a file in vercel-public/ (the copied /assets folder) comes here; see
// vercel.json. Vercel keeps no files between function instances, so the shop database lives in /tmp and starts EMPTY
// on every new instance. The site therefore runs as the real shop with direct ordering CLOSED (marketplace buttons,
// no prices) and the admin switched off. Taking real orders needs a server with permanent storage, or a hosted
// database: see README, "Hosting on Vercel".
import { loadConfig, productionProblems } from "../server/lib/config.js";
import { createLogger } from "../server/lib/logger.js";
import { createContext } from "../server/context.js";
import { createRequestHandler } from "../server/app.js";

/** The settings this host needs, unless the Vercel project sets them itself. */
export function vercelEnv(env = process.env) {
  const out = { ...env };
  out.NODE_ENV ||= "production";
  out.DATA_DIR ||= "/tmp/keripik-goyang";
  out.TRUST_PROXY ||= "1"; // Vercel's proxy sets X-Forwarded-For: rate limits must count the visitor, not the proxy
  out.EPHEMERAL_STORAGE ||= "1";
  if (!out.PUBLIC_BASE_URL && out.VERCEL_PROJECT_PRODUCTION_URL) out.PUBLIC_BASE_URL = `https://${out.VERCEL_PROJECT_PRODUCTION_URL}`;
  return out;
}

function unavailable(res) {
  res.writeHead(503, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "Retry-After": "300" });
  res.end("Situs Keripik Goyang sedang disiapkan. Silakan coba lagi nanti.");
}

function boot() {
  const log = createLogger({ level: process.env.LOG_LEVEL || "info" });
  try {
    const cfg = loadConfig(vercelEnv());
    const problems = productionProblems(cfg);
    if (problems.length) {
      log.error("the site cannot start until the Vercel settings are fixed", { problems });
      return (req, res) => unavailable(res);
    }
    return createRequestHandler(createContext({ cfg, log }));
  } catch (err) {
    log.error("the site failed to start", { err });
    return (req, res) => unavailable(res);
  }
}

let handle = null;

export default function handler(req, res) {
  handle ??= boot();
  return handle(req, res);
}

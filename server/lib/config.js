// Runtime configuration: environment variables only. Secrets (the Midtrans server key) live here and nowhere else:
// never in the database, never in a public file, never sent to the browser, never logged.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Reads .env (KEY=value lines) next to package.json when it exists. Real environment variables win. */
export function loadEnvFile(file = path.join(ROOT, ".env")) {
  if (!fs.existsSync(file)) return false;
  process.loadEnvFile(file);
  return true;
}

export function loadConfig(env = process.env, overrides = {}) {
  const nodeEnv = env.NODE_ENV || "development";
  const production = nodeEnv === "production";
  const demo = overrides.demo ?? env.DEMO === "1";
  if (production && demo) throw new Error("DEMO mode must never run with NODE_ENV=production.");

  const midtransEnvironment = env.MIDTRANS_ENV === "production" ? "production" : "sandbox";
  const { midtrans: midtransOverrides = {}, ...otherOverrides } = overrides;
  const cfg = {
    nodeEnv,
    production,
    demo,
    host: env.HOST || "127.0.0.1",
    port: Number(env.PORT || 3000),
    dataDir: path.resolve(env.DATA_DIR || path.join(ROOT, "data")),
    // Set on hosts that wipe files (Vercel): the database starts empty on every new instance, so the admin is switched
    // off and direct ordering can never open there. See README, "Hosting on Vercel".
    ephemeralStorage: env.EPHEMERAL_STORAGE === "1",
    publicDir: path.join(ROOT, "public"),
    contentDir: path.join(ROOT, "server", "content"),
    baseUrl: (env.PUBLIC_BASE_URL || "").replace(/\/+$/, ""),
    trustProxy: env.TRUST_PROXY === "1",
    logLevel: env.LOG_LEVEL || "info",
    midtrans: {
      serverKey: env.MIDTRANS_SERVER_KEY || "",
      environment: midtransEnvironment,
      baseUrl: (env.MIDTRANS_BASE_URL || "").replace(/\/+$/, ""),
      timeoutMs: Number(env.MIDTRANS_TIMEOUT_MS || 15000),
    },
    // The official channels; the owner can override them in the admin settings page.
    links: {
      shopee: "https://s.shopee.co.id/5fpBb0Cww1",
      tiktokShop: "https://vt.tiktok.com/ZSbyaGMgj/?page=Mall",
      instagram: "https://www.instagram.com/keripik.goyang",
      tiktok: "https://tiktok.com/@keripik.goyang1",
    },
    ...otherOverrides,
  };
  cfg.midtrans = { ...cfg.midtrans, ...midtransOverrides };
  if (!cfg.midtrans.baseUrl) cfg.midtrans.baseUrl = cfg.midtrans.environment === "production" ? "https://api.midtrans.com" : "https://api.sandbox.midtrans.com";
  return cfg;
}

/** Problems that must stop a production server from starting. Returns a list of plain-language messages. */
export function productionProblems(cfg) {
  const problems = [];
  if (!cfg.production) return problems;
  if (!/^https:\/\//.test(cfg.baseUrl)) problems.push("PUBLIC_BASE_URL must be set to the https:// address of the website.");
  const key = cfg.midtrans.serverKey;
  if (key) {
    const sandboxKey = key.startsWith("SB-");
    if (cfg.midtrans.environment === "production" && sandboxKey) problems.push("MIDTRANS_ENV=production but MIDTRANS_SERVER_KEY is a sandbox key (it starts with SB-).");
    if (cfg.midtrans.environment !== "production" && !sandboxKey) problems.push("MIDTRANS_SERVER_KEY looks like a production key but MIDTRANS_ENV is not 'production'. Set MIDTRANS_ENV=production, or use the sandbox key.");
  }
  return problems;
}

export const gatewayConfigured = (cfg) => Boolean(cfg.midtrans.serverKey);

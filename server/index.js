// Starts the shop: node server/index.js   (npm start)
import { loadEnvFile, loadConfig, productionProblems, gatewayConfigured } from "./lib/config.js";
import { createLogger } from "./lib/logger.js";
import { createContext } from "./context.js";
import { createServer } from "./app.js";
import { purgeExpiredSessions } from "./lib/auth.js";

loadEnvFile();
const cfg = loadConfig();
const problems = productionProblems(cfg);
if (problems.length) {
  console.error("The server will not start in production until this is fixed:");
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}

const log = createLogger({ level: cfg.logLevel });
const app = createContext({ cfg, log });
const server = createServer(app);

server.listen(cfg.port, cfg.host, () => {
  log.info("listening", { url: `http://${cfg.host}:${cfg.port}`, env: cfg.nodeEnv, demo: cfg.demo, gateway: gatewayConfigured(cfg) ? cfg.midtrans.environment : "not configured" });
  const { readiness } = app.checkout.snapshot();
  if (!readiness.orderingOpen) {
    const failing = readiness.checks.filter((c) => c.required && !c.ok).map((c) => c.label);
    log.warn("ordering is CLOSED", { reason: readiness.ok ? "ordering has not been switched on in the admin settings" : "go-live checklist incomplete", todo: failing });
  }
  if (gatewayConfigured(cfg)) log.info("payment notifications go to", { url: `${cfg.baseUrl || `http://${cfg.host}:${cfg.port}`}/api/webhooks/midtrans` });
});

// Background work once a minute: catch missed payment notifications, expire unpaid orders, clean old sessions.
let busy = false;
const timer = setInterval(async () => {
  if (busy) return;
  busy = true;
  try {
    const r = await app.payments.expireDue();
    if (r.checked || r.closedWithoutPayment) log.info("expiry job", r);
    purgeExpiredSessions(app.db, app.clock.now());
  } catch (err) {
    log.error("background job failed", { err });
  } finally {
    busy = false;
  }
}, 60_000);
timer.unref();

function shutdown(signal) {
  log.info("shutting down", { signal });
  clearInterval(timer);
  server.close(() => {
    app.db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 8000).unref();
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

// Request handlers catch their own errors, so reaching these means a bug outside a request. The state is unknown:
// record the reason in the log and exit, so the process manager (systemd, Docker, ...) starts a clean copy.
for (const event of ["uncaughtException", "unhandledRejection"]) {
  process.on(event, (err) => {
    log.error(event, { err });
    process.exit(1);
  });
}

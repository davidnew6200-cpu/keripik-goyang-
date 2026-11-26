// Builds the object every part of the server shares: configuration, database, clock and the services.
import path from "node:path";
import { openDb } from "./lib/db.js";
import { createMidtrans } from "./lib/payments/midtrans.js";
import { createPaymentService } from "./lib/payments/service.js";
import { createCheckout } from "./lib/checkout.js";
import { silentLogger } from "./lib/logger.js";

/** A clock that tests can move forward (to check expiry) without waiting. */
export function createClock() {
  return {
    offsetMs: 0,
    now() {
      return new Date(Date.now() + this.offsetMs);
    },
    advance(ms) {
      this.offsetMs += ms;
    },
  };
}

export function createContext({ cfg, log = silentLogger, clock = createClock(), fetchImpl = fetch, db } = {}) {
  const database = db ?? openDb(path.join(cfg.dataDir, "shop.db"));
  const midtrans = cfg.midtrans.serverKey ? createMidtrans({ serverKey: cfg.midtrans.serverKey, baseUrl: cfg.midtrans.baseUrl, timeoutMs: cfg.midtrans.timeoutMs, fetchImpl }) : null;
  const app = { cfg, db: database, log, clock, midtrans };
  app.payments = createPaymentService(app);
  app.checkout = createCheckout(app);
  return app;
}

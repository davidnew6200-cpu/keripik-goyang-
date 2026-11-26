// Demo mode only (npm run demo). Lets a person trying the shop locally "pay" for an order WITHOUT a real gateway:
// the local mock gateway settles the transaction and then sends a properly SIGNED notification to the real webhook,
// so the real code path (signature check, status re-check, stock commit) runs. Nothing is ever marked paid directly.
// This file is registered only when cfg.demo is true, and loadConfig refuses demo mode when NODE_ENV=production.
import * as V from "../lib/validate.js";
import { conflict, notFound } from "../lib/errors.js";

export function registerDemo(router, app) {
  const { cfg } = app;

  router.post("/api/demo/simulate", async (ctx) => {
    if (!cfg.demo || !app.demo) throw notFound();
    const body = V.obj(await ctx.json(), "body");
    const action = V.oneOf(body.action, "action", ["paid", "expired", "denied"]);
    const order = app.checkout.orderFor(body.code, body.token);
    const payment = app.payments.activePaymentOf(order.id);
    if (!payment || payment.provider !== "midtrans") throw conflict("no_gateway_payment", "Simulasi hanya untuk pembayaran lewat gateway (QRIS atau virtual account).");
    await app.demo.simulate(payment.gateway_order_id, action);
    return { ok: true, action };
  });
}

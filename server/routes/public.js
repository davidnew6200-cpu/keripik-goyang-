// The public API: catalogue, quote, checkout, order status, payment notifications. Rate limited, validated, no secrets.
import { loadCatalog, publicCatalog } from "../lib/catalog.js";
import { getSettings } from "../lib/settings.js";
import { buildQuote } from "../lib/cart.js";
import { computeReadiness } from "../lib/readiness.js";
import { methodStatus } from "../lib/payments/methods.js";
import { PROVINCES } from "../lib/regions.js";
import { whatsappLinks } from "../lib/wa.js";
import * as V from "../lib/validate.js";

const MINUTE = 60_000;

export function registerPublic(router, app) {
  const { cfg, db, clock, checkout, payments, limiter } = app;
  const limit = (name, max, windowMs) => (ctx) => limiter.hit(`${name}:${ctx.ip}`, { max, windowMs });
  const tokenOf = (ctx) => ctx.req.headers["x-order-token"] ?? ctx.query.t;

  router.get("/api/health", () => ({ ok: true, time: clock.now().toISOString() }));

  router.get("/api/store", () => {
    const { settings, catalog, readiness } = checkout.snapshot();
    return {
      name: settings.store_name,
      orderingOpen: readiness.orderingOpen,
      demo: cfg.demo,
      whatsapp: whatsappLinks(settings.whatsapp),
      paymentMethods: methodStatus(cfg, settings).filter((m) => m.usable).map((m) => ({ id: m.id, label: m.label, kind: m.kind, hint: m.hint, min: m.min, max: m.max })),
      provinces: PROVINCES,
      freeShippingMin: settings.free_shipping_min,
      serviceFee: settings.service_fee,
      maxPacksPerOrder: settings.max_packs_per_order,
      links: { shopee: settings.shopee_url, tiktokShop: settings.tiktokshop_url, instagram: cfg.links.instagram, tiktok: cfg.links.tiktok },
      business: { name: settings.legal_name || settings.store_name, address: settings.address, email: settings.email, phone: settings.phone, hours: settings.business_hours },
      policiesApproved: settings.policies_approved,
      hasBundlePrices: catalog.bundles.some((b) => b.enabled && b.compositions.some((c) => c.sellable && c.price != null)),
    };
  });

  router.get("/api/catalog", () => publicCatalog(loadCatalog(db)));

  router.post(
    "/api/cart/quote",
    async (ctx) => {
      const body = V.obj(await ctx.json(), "body");
      const { settings, catalog, readiness } = checkout.snapshot();
      const dest = body.destination && typeof body.destination === "object" ? { province: typeof body.destination.province === "string" ? body.destination.province : null, city: typeof body.destination.city === "string" ? body.destination.city : "" } : null;
      const quote = buildQuote(db, { items: body.items, discountCode: typeof body.discountCode === "string" ? body.discountCode : null, destination: dest, shippingRateId: body.shippingRateId }, { catalog, settings, now: clock.now(), orderingOpen: readiness.orderingOpen });
      const methods = methodStatus(cfg, settings, quote.total ?? quote.totalBeforeShipping).filter((m) => m.enabled).map((m) => ({ id: m.id, label: m.label, kind: m.kind, hint: m.hint, usable: m.usable, reason: m.reason }));
      const { needs, ...rest } = quote;
      return { ...rest, paymentMethods: methods };
    },
    { before: limit("quote", 120, MINUTE) },
  );

  router.post("/api/orders", async (ctx) => ({ status: 201, ...(await checkout.placeOrder(await ctx.json())) }), { before: limit("order", 12, 10 * MINUTE) });

  router.post("/api/orders/lookup", async (ctx) => {
    const body = V.obj(await ctx.json(), "body");
    return checkout.lookup(body.code, body.phone);
  }, { before: limit("lookup", 20, 10 * MINUTE) });

  router.get("/api/orders/:code", (ctx) => checkout.view(ctx.params.code, tokenOf(ctx)), { before: limit("status", 240, 10 * MINUTE) });

  router.post("/api/orders/:code/pay", async (ctx) => {
    const body = V.obj(await ctx.json(), "body");
    return checkout.payAgain(ctx.params.code, tokenOf(ctx) ?? body.token, body.paymentMethod);
  }, { before: limit("pay", 20, 10 * MINUTE) });

  router.post("/api/orders/:code/cancel", async (ctx) => {
    const body = ctx.hasBody ? V.obj(await ctx.json(), "body") : {};
    return checkout.cancel(ctx.params.code, tokenOf(ctx) ?? body.token);
  }, { before: limit("cancel", 10, 10 * MINUTE) });

  router.post("/api/orders/:code/proof", async (ctx) => {
    const body = V.obj(await ctx.json({ limit: 5 * 1024 * 1024 }), "body");
    return checkout.uploadProof(ctx.params.code, tokenOf(ctx) ?? body.token, body);
  }, { before: limit("proof", 10, 10 * MINUTE) });

  router.get("/api/orders/:code/qr", async (ctx) => {
    const { buffer, contentType } = await checkout.qrImage(ctx.params.code, tokenOf(ctx));
    ctx.sendBuffer(200, buffer, contentType, { "Cache-Control": "private, max-age=60" });
  }, { before: limit("qr", 60, 10 * MINUTE) });

  // Payment notifications from Midtrans. Authenticated by the signature inside the body, not by IP or cookie.
  router.post("/api/webhooks/midtrans", async (ctx) => {
    const raw = await ctx.raw({ limit: 100 * 1024 });
    const { status, body } = await payments.handleMidtransNotification(raw);
    ctx.reply(body, status);
  });
}

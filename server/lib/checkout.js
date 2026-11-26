// The customer-facing order flow: validate, quote, create the order, start the payment, look orders up.
import crypto from "node:crypto";
import * as V from "./validate.js";
import { tx } from "./db.js";
import { ApiError, badRequest, forbidden, notFound, unavailable } from "./errors.js";
import { loadCatalog } from "./catalog.js";
import { getSettings } from "./settings.js";
import { buildQuote } from "./cart.js";
import { computeReadiness } from "./readiness.js";
import { METHODS, methodStatus } from "./payments/methods.js";
import { GatewayError } from "./payments/midtrans.js";
import * as orders from "./orders.js";
import { whatsappLinks } from "./wa.js";

const REFRESH_AFTER_MS = 8_000;

function validateCheckout(body) {
  const b = V.obj(body, "body");
  if (typeof b.website === "string" && b.website.trim() !== "") throw badRequest("rejected", "Permintaan ditolak."); // honeypot field, humans never fill it
  const c = V.obj(b.customer, "customer");
  const a = V.obj(b.address, "address");
  if (b.consent !== true) throw badRequest("consent_required", "Anda perlu menyetujui kebijakan privasi untuk melanjutkan.", { field: "consent" });
  return {
    items: V.array(b.items, "items", { min: 1, max: 30 }),
    customer: {
      name: V.str(c.name, "customer.name", { min: 2, max: 80, label: "Nama lengkap" }),
      phone: V.phone(c.phone, "customer.phone"),
      email: V.email(c.email, "customer.email"),
    },
    address: {
      line: V.str(a.line, "address.line", { min: 8, max: 200, label: "Alamat lengkap" }),
      province: V.province(a.province, "address.province"),
      city: V.str(a.city, "address.city", { max: 80, label: "Kota/Kabupaten" }),
      district: V.str(a.district, "address.district", { max: 80, label: "Kecamatan" }),
      village: V.str(a.village, "address.village", { max: 80, optional: true, label: "Kelurahan/Desa" }),
      postalCode: V.postalCode(a.postalCode, "address.postalCode"),
      notes: V.str(a.notes, "address.notes", { max: 200, optional: true, label: "Catatan pengiriman" }),
    },
    shippingRateId: V.int(b.shippingRateId, "shippingRateId", { min: 1, label: "Pengiriman" }),
    method: V.oneOf(b.paymentMethod, "paymentMethod", Object.keys(METHODS)),
    discountCode: V.str(b.discountCode, "discountCode", { max: 30, optional: true }),
    idempotencyKey: V.str(b.idempotencyKey, "idempotencyKey", { min: 16, max: 64, pattern: /^[A-Za-z0-9_-]+$/ }),
  };
}

export function createCheckout(app) {
  const { db, cfg, clock, payments } = app;
  const now = () => clock.now();

  const snapshot = () => {
    const settings = getSettings(db);
    const catalog = loadCatalog(db);
    const readiness = computeReadiness(db, cfg, settings, catalog);
    return { settings, catalog, readiness };
  };

  function tokenMatches(order, token) {
    if (typeof token !== "string" || token.length < 8 || token.length > 64) return false;
    const a = Buffer.from(order.public_token);
    const b = Buffer.from(token);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  /** The order a visitor may see: needs the unguessable token. The same error for "no such order" and "wrong token". */
  function orderFor(code, token) {
    const order = orders.getByCode(db, code);
    if (!order || !tokenMatches(order, token)) throw notFound("Pesanan tidak ditemukan.");
    return order;
  }

  function present(order, extra = {}) {
    const settings = getSettings(db);
    const payment = payments.latestPaymentOf(order.id);
    return {
      order: orders.publicView(db, order),
      payment: payments.paymentView(order, payment, settings),
      token: order.public_token,
      whatsapp: whatsappLinks(settings.whatsapp, order.code),
      ...extra,
    };
  }

  async function placeOrder(body) {
    const input = validateCheckout(body);
    const replay = db.prepare("SELECT * FROM orders WHERE idempotency_key = ?").get(input.idempotencyKey);
    if (replay) return { ...present(orders.getById(db, replay.id)), replayed: true };

    const { settings, catalog, readiness } = snapshot();
    if (!readiness.orderingOpen) throw unavailable("ordering_closed", "Pemesanan langsung belum dibuka. Silakan pesan lewat Shopee atau TikTok Shop, atau hubungi kami lewat WhatsApp.");
    const quote = buildQuote(
      db,
      { items: input.items, discountCode: input.discountCode, destination: { province: input.address.province, city: input.address.city }, shippingRateId: input.shippingRateId },
      { catalog, settings, now: now(), orderingOpen: true },
    );
    if (input.discountCode && quote.discount && !quote.discount.ok) throw badRequest("discount_invalid", quote.discount.reason, { field: "discountCode" });
    if (!quote.canCheckout) {
      const errors = quote.issues.filter((i) => i.severity === "error");
      throw badRequest("cart_invalid", errors[0]?.message ?? "Pesanan tidak dapat diproses. Periksa isi keranjang dan pengiriman.", { issues: errors });
    }
    const method = methodStatus(cfg, settings, quote.total).find((m) => m.id === input.method);
    if (!method?.usable) throw badRequest("method_unavailable", method?.reason ?? "Metode pembayaran tidak tersedia.", { field: "paymentMethod" });

    const expiresAt = new Date(now().getTime() + settings[METHODS[input.method].expirySetting] * 60_000);
    const { order, created } = tx(db, () => orders.createRecord(db, { quote, customer: input.customer, address: input.address, method: input.method, idempotencyKey: input.idempotencyKey, now: now(), expiresAt }));
    if (!created) return { ...present(order), replayed: true };

    let paymentError = null;
    try {
      await payments.start(order.id, input.method);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      paymentError = { code: error.code, message: error.message };
    }
    return { ...present(orders.getById(db, order.id), { paymentError }), replayed: false };
  }

  async function view(code, token) {
    let order = orderFor(code, token);
    const payment = payments.activePaymentOf(order.id);
    if (payment?.provider === "midtrans" && payment.status === "pending") {
      const checkedAt = payment.last_checked_at ? Date.parse(payment.last_checked_at) : 0;
      if (now().getTime() - checkedAt > REFRESH_AFTER_MS) {
        await payments.refresh(payment.id);
        order = orders.getById(db, order.id);
      }
    }
    return present(order);
  }

  /** "Cek pesanan": the order code plus the WhatsApp number used at checkout. */
  async function lookup(codeRaw, phoneRaw) {
    const code = V.str(codeRaw, "code", { min: 6, max: 30, label: "Nomor pesanan", pattern: /^[A-Za-z0-9-]+$/ }).toUpperCase();
    const phone = V.phone(phoneRaw, "phone");
    const order = orders.getByCode(db, code);
    if (!order || order.customer_phone !== phone) throw notFound("Pesanan tidak ditemukan. Periksa nomor pesanan dan nomor WhatsApp yang dipakai saat memesan.");
    return view(order.code, order.public_token);
  }

  async function payAgain(code, token, methodId) {
    const order = orderFor(code, token);
    const id = V.oneOf(methodId, "paymentMethod", Object.keys(METHODS));
    let paymentError = null;
    try {
      await payments.start(order.id, id);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      if (error.status !== 502) throw error;
      paymentError = { code: error.code, message: error.message };
    }
    return present(orders.getById(db, order.id), { paymentError });
  }

  async function cancel(code, token) {
    const order = orderFor(code, token);
    await payments.cancelUnpaidOrder(order.id, "customer");
    return present(orders.getById(db, order.id));
  }

  function uploadProof(code, token, body) {
    const order = orderFor(code, token);
    const b = V.obj(body, "body");
    payments.saveProof(order, b.dataBase64);
    return present(orders.getById(db, order.id));
  }

  async function qrImage(code, token) {
    const order = orderFor(code, token);
    const payment = payments.activePaymentOf(order.id);
    if (!payment || payment.method !== "qris" || !payment.qr_url || !app.midtrans) throw notFound("Kode QR tidak tersedia.");
    try {
      return await app.midtrans.qrImage(payment.qr_url);
    } catch (error) {
      if (error instanceof GatewayError) throw new ApiError(502, "qr_unavailable", "Kode QR belum dapat ditampilkan. Muat ulang halaman atau pilih metode lain.");
      throw error;
    }
  }

  return { placeOrder, view, lookup, payAgain, cancel, uploadProof, qrImage, snapshot, orderFor };
}

export { forbidden };

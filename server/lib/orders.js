// Orders: creation, the status state machine, and the effects of a confirmed payment. Everything here is
// synchronous and database-only (no network), so each public function can run inside one atomic transaction.
import crypto from "node:crypto";
import * as stock from "./stock.js";
import * as discounts from "./discounts.js";
import { attempt } from "./db.js";
import { conflict } from "./errors.js";

export const STATUS_LABEL = {
  pending_payment: "Menunggu Pembayaran",
  payment_verification: "Verifikasi Pembayaran",
  paid: "Dibayar",
  processing: "Diproses",
  ready_to_ship: "Siap Dikirim",
  shipped: "Dikirim",
  delivered: "Selesai",
  cancelled: "Dibatalkan",
  refunded: "Dikembalikan",
};

// Who may move an order where. Gateway payments reach "paid" only through a verified notification (see payments/service.js);
// the admin API never offers "paid" for them.
export const NEXT = {
  pending_payment: ["payment_verification", "paid", "cancelled"],
  payment_verification: ["paid", "pending_payment", "cancelled"],
  paid: ["processing", "cancelled", "refunded"],
  processing: ["ready_to_ship", "cancelled", "refunded"],
  ready_to_ship: ["shipped", "cancelled", "refunded"],
  shipped: ["delivered", "refunded"],
  delivered: ["refunded"],
  cancelled: [],
  refunded: [],
};

export const isFinal = (status) => NEXT[status].length === 0;

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no I, O, 0, 1
export function newCode(db, now) {
  // The date in the code is the Jakarta (WIB, UTC+7) date, which is what customers see on their own calendar.
  const d = new Date(now.getTime() + 7 * 3_600_000).toISOString().slice(2, 10).replace(/-/g, "");
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const rnd = Array.from(crypto.randomBytes(5), (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
    const code = `KG-${d}-${rnd}`;
    if (!db.prepare("SELECT 1 FROM orders WHERE code = ?").get(code)) return code;
  }
  throw new Error("could not generate a unique order code");
}

export const getByCode = (db, code) => db.prepare("SELECT * FROM orders WHERE code = ?").get(String(code ?? ""));
export const getById = (db, id) => db.prepare("SELECT * FROM orders WHERE id = ?").get(id);
export const itemsOf = (db, orderId) => db.prepare("SELECT * FROM order_items WHERE order_id = ? ORDER BY id").all(orderId);

export function needsOf(db, orderId) {
  const need = {};
  for (const item of itemsOf(db, orderId)) for (const [sku, per] of Object.entries(JSON.parse(item.packs_json))) need[sku] = (need[sku] ?? 0) + per * item.qty;
  return need;
}

export function addEvent(db, orderId, type, { from = null, to = null, actor = "system", note = null } = {}, at) {
  db.prepare("INSERT INTO order_events (order_id, at, type, from_status, to_status, actor, note) VALUES (?, ?, ?, ?, ?, ?, ?)").run(orderId, at, type, from, to, actor, note);
}

/**
 * Creates the order, its lines and its history, reserves stock and counts the discount code use.
 * Idempotent: the same idempotency key returns the order that already exists.
 * Must run inside tx().
 */
export function createRecord(db, a) {
  const existing = db.prepare("SELECT * FROM orders WHERE idempotency_key = ?").get(a.idempotencyKey);
  if (existing) return { order: existing, created: false };

  const at = a.now.toISOString();
  const code = newCode(db, a.now);
  const q = a.quote;
  const res = db
    .prepare(
      `INSERT INTO orders (code, public_token, idempotency_key, status, customer_name, customer_phone, customer_email,
        address_line, province, city, district, village, postal_code, delivery_notes,
        subtotal, bundle_savings, discount_code, discount_amount, shipping_rate_id, shipping_label, shipping_fee, service_fee, total,
        payment_method, payment_expires_at, stock_state, consent_at, created_at, updated_at)
       VALUES (?, ?, ?, 'pending_payment', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', ?, ?, ?)`,
    )
    .run(
      code, crypto.randomBytes(18).toString("base64url"), a.idempotencyKey,
      a.customer.name, a.customer.phone, a.customer.email,
      a.address.line, a.address.province, a.address.city, a.address.district, a.address.village, a.address.postalCode, a.address.notes,
      q.subtotal, q.bundleSavings, q.discount?.ok ? q.discount.code : null, q.discountAmount,
      q.shipping.selected.id, q.shipping.selected.label, q.shipping.fee, q.serviceFee, q.total,
      a.method, a.expiresAt.toISOString(), at, at, at,
    );
  const orderId = Number(res.lastInsertRowid);

  const addItem = db.prepare("INSERT INTO order_items (order_id, line_type, ref_code, comp_id, label, detail, qty, unit_price, regular_unit_price, line_total, packs_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  for (const l of q.lines) addItem.run(orderId, l.type, l.ref, l.comp ?? null, l.label, l.detail, l.qty, l.unitPrice, l.regularUnitPrice, l.lineTotal, JSON.stringify(l.packs));

  stock.reserve(db, q.needs, orderId, at); // throws "insufficient_stock" if someone else took the last packs
  if (q.discount?.ok && !discounts.redeem(db, q.discount.code)) throw conflict("discount_exhausted", "Kode diskon baru saja habis dipakai.");
  addEvent(db, orderId, "created", { to: "pending_payment", actor: "customer" }, at);
  return { order: getById(db, orderId), created: true };
}

/**
 * Moves an order to a new status if the state machine allows it, with the stock and timestamp effects.
 * opts: { actor, note, now, restock }  (restock: when cancelling or refunding a PAID order, put the packs back)
 */
export function transition(db, orderId, to, opts = {}) {
  const order = getById(db, orderId);
  if (!order) throw conflict("not_found", "Pesanan tidak ditemukan.");
  if (!NEXT[order.status].includes(to)) throw conflict("invalid_transition", `Pesanan berstatus "${STATUS_LABEL[order.status]}" tidak dapat diubah menjadi "${STATUS_LABEL[to]}".`, { from: order.status, to });
  const at = (opts.now ?? new Date()).toISOString();
  const actor = opts.actor ?? "system";
  const need = needsOf(db, orderId);
  const sets = { status: to, updated_at: at };

  if (to === "paid") {
    if (order.stock_state === "reserved") stock.commit(db, need, orderId, at);
    sets.stock_state = "committed";
    sets.paid_at = at;
  } else if (to === "cancelled" || to === "refunded") {
    if (order.stock_state === "reserved") {
      stock.release(db, need, orderId, at, "release");
      sets.stock_state = "released";
    } else if (order.stock_state === "committed") {
      // The packs were sold. Put them back only if they are still with us (default: not yet shipped).
      const goodsStillHere = ["paid", "processing", "ready_to_ship"].includes(order.status);
      const putBack = opts.restock ?? goodsStillHere;
      if (putBack) stock.restock(db, need, orderId, at, opts.adminId ?? null, `Pesanan ${to === "cancelled" ? "dibatalkan" : "dikembalikan"}`);
      sets.stock_state = putBack ? "released" : "committed";
    }
    if (to === "cancelled") {
      sets.cancelled_at = at;
      sets.cancel_reason = opts.reason ?? null;
    }
  } else if (to === "shipped") sets.shipped_at = at;
  else if (to === "delivered") sets.delivered_at = at;

  const cols = Object.keys(sets);
  db.prepare(`UPDATE orders SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`).run(...cols.map((c) => sets[c]), orderId);
  addEvent(db, orderId, `status:${to}`, { from: order.status, to, actor, note: opts.note ?? opts.reason ?? null }, at);
  return getById(db, orderId);
}

/**
 * A payment was confirmed (by a verified gateway notification, or by an admin approving a manual transfer).
 * Handles the normal case and the awkward ones:
 *  - normal: pending order becomes paid and stock is committed;
 *  - late: the order had already expired. If the packs are still available the order is revived as paid, otherwise it is
 *    flagged for a refund;
 *  - duplicate: the order was already paid by another payment, so it is flagged for a refund.
 */
export function applyPaid(db, orderId, paymentId, { now, actor, source }) {
  const at = now.toISOString();
  const payment = db.prepare("SELECT * FROM payments WHERE id = ?").get(paymentId);
  if (payment.status === "paid") return { changed: false, outcome: "already_paid" };
  db.prepare("UPDATE payments SET status = 'paid', paid_at = ?, updated_at = ?, error = NULL WHERE id = ?").run(at, at, paymentId);
  const order = getById(db, orderId);

  if (order.status === "pending_payment" || order.status === "payment_verification") {
    transition(db, orderId, "paid", { actor, now, note: `Pembayaran diterima (${source})` });
    return { changed: true, outcome: "paid" };
  }
  if (order.status === "cancelled") {
    const need = needsOf(db, orderId);
    try {
      // All-or-nothing: if any product is short, nothing stays reserved (the savepoint undoes the partial work).
      attempt(db, () => {
        stock.reserve(db, need, orderId, at);
        stock.commit(db, need, orderId, at);
        db.prepare("UPDATE orders SET status = 'paid', stock_state = 'committed', paid_at = ?, cancelled_at = NULL, cancel_reason = NULL, updated_at = ? WHERE id = ?").run(at, at, orderId);
      });
      addEvent(db, orderId, "status:paid", { from: "cancelled", to: "paid", actor, note: `Pembayaran masuk setelah pesanan kedaluwarsa (${source}); stok masih ada, pesanan dihidupkan kembali.` }, at);
      return { changed: true, outcome: "revived" };
    } catch (error) {
      if (error.code !== "insufficient_stock") throw error;
      db.prepare("UPDATE orders SET attention = 'late_payment_no_stock', updated_at = ? WHERE id = ?").run(at, orderId);
      addEvent(db, orderId, "attention", { actor, note: "Pembayaran masuk setelah pesanan kedaluwarsa dan stok sudah habis. Perlu refund." }, at);
      return { changed: true, outcome: "needs_refund" };
    }
  }
  // Already paid, shipped, refunded...: a second payment for the same order.
  db.prepare("UPDATE orders SET attention = 'duplicate_payment', updated_at = ? WHERE id = ?").run(at, orderId);
  addEvent(db, orderId, "attention", { actor, note: "Pembayaran ganda diterima untuk pesanan ini. Perlu refund." }, at);
  return { changed: true, outcome: "duplicate" };
}

export const maskPhone = (phone) => (phone ? `••••${String(phone).slice(-4)}` : "");

const EVENT_TEXT = {
  created: "Pesanan dibuat",
  "status:payment_verification": "Bukti pembayaran diterima dan sedang diperiksa",
  "status:paid": "Pembayaran diterima",
  "status:processing": "Pesanan sedang diproses",
  "status:ready_to_ship": "Pesanan siap dikirim",
  "status:shipped": "Pesanan dikirim",
  "status:delivered": "Pesanan selesai",
  "status:cancelled": "Pesanan dibatalkan",
  "status:refunded": "Pesanan dikembalikan",
  "status:pending_payment": "Bukti pembayaran belum dapat diterima, silakan kirim ulang",
};

/** What a customer may see about an order. */
export function publicView(db, order) {
  const names = Object.fromEntries(db.prepare("SELECT sku, name FROM products").all().map((p) => [p.sku, p.name]));
  const items = itemsOf(db, order.id).map((i) => {
    const packs = JSON.parse(i.packs_json);
    return {
      type: i.line_type,
      label: i.label,
      detail: i.detail,
      qty: i.qty,
      unitPrice: i.unit_price,
      regularUnitPrice: i.regular_unit_price,
      lineTotal: i.line_total,
      composition: i.line_type === "bundle" ? Object.entries(packs).map(([sku, qty]) => ({ name: names[sku] ?? sku, qty })) : null,
    };
  });
  const timeline = db
    .prepare("SELECT at, type FROM order_events WHERE order_id = ? ORDER BY id")
    .all(order.id)
    .filter((e) => EVENT_TEXT[e.type])
    .map((e) => ({ at: e.at, text: EVENT_TEXT[e.type] }));
  return {
    code: order.code,
    status: order.status,
    statusLabel: STATUS_LABEL[order.status],
    createdAt: order.created_at,
    paidAt: order.paid_at,
    shippedAt: order.shipped_at,
    deliveredAt: order.delivered_at,
    cancelledAt: order.cancelled_at,
    cancelReason: order.cancel_reason,
    items,
    subtotal: order.subtotal,
    bundleSavings: order.bundle_savings,
    discountCode: order.discount_code,
    discountAmount: order.discount_amount,
    shippingLabel: order.shipping_label,
    shippingFee: order.shipping_fee,
    serviceFee: order.service_fee,
    total: order.total,
    customer: { name: order.customer_name, phoneMasked: maskPhone(order.customer_phone) },
    destination: order.city ? `${order.city}, ${order.province}` : null,
    tracking: order.tracking_number ? { courier: order.tracking_courier, number: order.tracking_number } : null,
    expiresAt: order.payment_expires_at,
    timeline,
  };
}

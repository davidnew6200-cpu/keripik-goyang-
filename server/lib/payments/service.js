// Payment orchestration: creating charges, applying gateway state, notifications, reconciliation, expiry and manual proofs.
//
// Safety rules enforced here:
//  - an order becomes PAID only from a payment whose state was confirmed by the gateway's own status API
//    (a notification triggers the re-check; its content is never trusted for the amount or the state), or from an admin
//    approving a manual transfer proof. Returning to a "success" page changes nothing.
//  - the amount confirmed by the gateway must equal the amount we asked for, otherwise the order is flagged, not paid.
//  - every notification is stored under a unique key, so duplicates and replays are harmless.
//  - no database transaction is ever held open while waiting for the network.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { tx } from "../db.js";
import * as orders from "../orders.js";
import { getSettings } from "../settings.js";
import { METHODS, methodStatus } from "./methods.js";
import { GatewayError } from "./midtrans.js";
import { ApiError, badRequest, conflict, notFound } from "../errors.js";

const MAX_PROOF_BYTES = 3 * 1024 * 1024;
const MAX_PROOFS_PER_ORDER = 5;

/** The file type, from the file's own first bytes (never from the name or type the browser claims). */
export function sniffImage(buf) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { ext: "jpg", mime: "image/jpeg" };
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { ext: "png", mime: "image/png" };
  if (buf.length >= 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") return { ext: "webp", mime: "image/webp" };
  if (buf.length >= 5 && buf.subarray(0, 5).toString("ascii") === "%PDF-") return { ext: "pdf", mime: "application/pdf" };
  return null;
}

export function createPaymentService({ db, cfg, log, clock, midtrans }) {
  const now = () => clock.now();
  const iso = () => now().toISOString();
  const getPayment = (id) => db.prepare("SELECT * FROM payments WHERE id = ?").get(id);
  const activePaymentOf = (orderId) => db.prepare("SELECT * FROM payments WHERE order_id = ? AND status IN ('pending','awaiting_verification') ORDER BY id DESC LIMIT 1").get(orderId);
  const latestPaymentOf = (orderId) => db.prepare("SELECT * FROM payments WHERE order_id = ? ORDER BY id DESC LIMIT 1").get(orderId);

  const flag = (order, attention, note) => {
    const at = iso();
    db.prepare("UPDATE orders SET attention = ?, updated_at = ? WHERE id = ?").run(attention, at, order.id);
    orders.addEvent(db, order.id, "attention", { actor: "system", note }, at);
    log.warn("order needs attention", { order: order.code, attention });
  };

  function expiryFor(order, method, settings) {
    const byMethod = new Date(now().getTime() + settings[method.expirySetting] * 60_000);
    const hardLimit = new Date(Date.parse(order.created_at) + settings.order_max_hours * 3_600_000);
    return byMethod < hardLimit ? byMethod : hardLimit;
  }

  /** Cancels whatever payment is still open for an order (at the gateway too, as far as possible). */
  async function cancelOpenPayments(order, why) {
    const open = db.prepare("SELECT * FROM payments WHERE order_id = ? AND status IN ('pending','awaiting_verification')").all(order.id);
    for (const p of open) {
      if (p.provider === "midtrans" && midtrans && p.gateway_order_id) {
        try {
          await midtrans.cancel(p.gateway_order_id);
        } catch (err) {
          log.warn("gateway cancel failed (continuing)", { order: order.code, err });
        }
      }
      db.prepare("UPDATE payments SET status = 'cancelled', error = ?, updated_at = ? WHERE id = ? AND status IN ('pending','awaiting_verification')").run(why, iso(), p.id);
    }
  }

  /** Starts a payment attempt for an unpaid order. Returns the payment row. */
  async function start(orderId, methodId) {
    const order = orders.getById(db, orderId);
    if (!order) throw notFound("Pesanan tidak ditemukan.");
    if (order.status !== "pending_payment") throw conflict("order_not_payable", "Pesanan ini sudah tidak menunggu pembayaran.");
    const settings = getSettings(db);
    const status = methodStatus(cfg, settings, order.total).find((m) => m.id === methodId);
    if (!status || !status.usable) throw badRequest("method_unavailable", status?.reason ?? "Metode pembayaran tidak tersedia.", { field: "paymentMethod" });
    const method = METHODS[methodId];
    const expiresAt = expiryFor(order, method, settings);
    if (expiresAt <= now()) throw conflict("order_expired", "Batas waktu pembayaran pesanan ini sudah habis. Silakan buat pesanan baru.");

    await cancelOpenPayments(order, "Diganti metode lain");

    const at = iso();
    const attemptNo = db.prepare("SELECT COUNT(*) AS n FROM payments WHERE order_id = ?").get(order.id).n + 1;
    // Midtrans never accepts the same order id twice, so every attempt gets its own.
    const gatewayOrderId = method.provider === "midtrans" ? `${order.code}-${attemptNo}` : null;
    const paymentId = tx(db, () => {
      const res = db
        .prepare("INSERT INTO payments (order_id, provider, method, gateway_order_id, amount, status, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?)")
        .run(order.id, method.provider, method.id, gatewayOrderId, order.total, expiresAt.toISOString(), at, at);
      db.prepare("UPDATE orders SET payment_method = ?, payment_expires_at = ?, updated_at = ? WHERE id = ?").run(method.id, expiresAt.toISOString(), at, order.id);
      return Number(res.lastInsertRowid);
    });
    if (method.provider === "manual") return getPayment(paymentId);

    try {
      const result = await midtrans.charge({
        gatewayOrderId,
        amount: order.total,
        method,
        expiryMinutes: Math.max(1, Math.ceil((expiresAt.getTime() - now().getTime()) / 60_000)),
      });
      db.prepare("UPDATE payments SET gateway_transaction_id = ?, va_bank = ?, va_number = ?, qr_url = ?, raw = ?, updated_at = ? WHERE id = ?").run(
        result.transactionId, result.vaBank, result.vaNumber, result.qrUrl, JSON.stringify(result.raw), iso(), paymentId,
      );
      return getPayment(paymentId);
    } catch (err) {
      const message = err instanceof GatewayError ? err.message : "Gagal membuat pembayaran.";
      db.prepare("UPDATE payments SET status = 'failed', error = ?, updated_at = ? WHERE id = ?").run(message, iso(), paymentId);
      log.warn("gateway charge failed", { order: order.code, method: method.id, err });
      throw new ApiError(502, "payment_start_failed", "Pembayaran belum dapat dibuat. Silakan coba lagi atau pilih metode lain.", { retryable: true });
    }
  }

  /** Applies a confirmed gateway state to a payment (and its order). Runs inside a transaction. */
  function applyGatewayState(paymentId, st, source) {
    const at = iso();
    db.prepare("UPDATE payments SET last_checked_at = ?, gateway_transaction_id = COALESCE(gateway_transaction_id, ?) WHERE id = ?").run(at, st.transactionId, paymentId);
    const payment = getPayment(paymentId);
    const order = orders.getById(db, payment.order_id);

    const close = (newStatus, cancelOrderReason) => {
      if (payment.status !== "pending") return `ignored_${payment.status}`;
      db.prepare("UPDATE payments SET status = ?, updated_at = ? WHERE id = ?").run(newStatus, at, payment.id);
      if (cancelOrderReason && order.status === "pending_payment" && !activePaymentOf(order.id)) {
        orders.transition(db, order.id, "cancelled", { actor: "system", now: now(), reason: cancelOrderReason });
      }
      return newStatus;
    };

    switch (st.state) {
      case "paid": {
        if (st.grossAmount !== payment.amount) {
          flag(order, "amount_mismatch", `Gateway melaporkan pembayaran Rp ${st.grossAmount} untuk tagihan Rp ${payment.amount}. Tidak ditandai lunas.`);
          return "amount_mismatch";
        }
        return orders.applyPaid(db, order.id, payment.id, { now: now(), actor: "gateway", source }).outcome;
      }
      case "pending":
        return "pending";
      case "expired":
        return close("expired", "Pembayaran kedaluwarsa");
      case "failed":
        return close("failed", null); // the shopper may still pay another way until the order itself expires
      case "cancelled":
        return close("cancelled", null);
      case "refunded": {
        db.prepare("UPDATE payments SET status = 'refunded', updated_at = ? WHERE id = ?").run(at, payment.id);
        if (orders.NEXT[order.status].includes("refunded")) orders.transition(db, order.id, "refunded", { actor: "gateway", now: now(), note: "Refund dari gateway pembayaran" });
        else flag(order, "refund_unexpected", `Refund dari gateway untuk pesanan berstatus ${order.status}.`);
        return "refunded";
      }
      case "partial_refund":
        flag(order, "partial_refund", "Gateway melaporkan refund sebagian. Periksa manual.");
        return "partial_refund";
      case "chargeback":
        flag(order, "chargeback", "Gateway melaporkan chargeback. Periksa manual.");
        return "chargeback";
      default:
        log.warn("unknown gateway state", { order: order.code, state: st.state });
        return "unknown";
    }
  }

  /** Re-reads a pending gateway payment from the gateway and applies the answer. Safe to call often. */
  async function refresh(paymentId) {
    const p = getPayment(paymentId);
    if (!p || p.provider !== "midtrans" || p.status !== "pending" || !p.gateway_order_id || !midtrans) return p;
    let st;
    try {
      st = await midtrans.status(p.gateway_order_id);
    } catch (err) {
      db.prepare("UPDATE payments SET last_checked_at = ? WHERE id = ?").run(iso(), p.id);
      if (!(err instanceof GatewayError && err.status === 404)) log.warn("status check failed", { payment: p.id, err });
      return getPayment(paymentId);
    }
    tx(db, () => applyGatewayState(paymentId, st, "status-check"));
    return getPayment(paymentId);
  }

  /** The webhook. Returns { status, body } for the HTTP layer. */
  async function handleMidtransNotification(rawBody) {
    if (!midtrans) return { status: 503, body: { error: "gateway_not_configured" } };
    let body;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return { status: 400, body: { error: "invalid_json" } };
    }
    const required = ["order_id", "status_code", "gross_amount", "signature_key", "transaction_status"];
    if (!body || typeof body !== "object" || required.some((k) => typeof body[k] !== "string")) return { status: 400, body: { error: "invalid_notification" } };
    if (!midtrans.verifySignature(body)) {
      log.warn("webhook signature rejected", { order_id: body.order_id });
      return { status: 401, body: { error: "invalid_signature" } };
    }
    const payment = db.prepare("SELECT * FROM payments WHERE gateway_order_id = ?").get(body.order_id);
    if (!payment) return { status: 200, body: { ignored: "unknown_order" } }; // e.g. a test notification; 200 stops retries

    const eventKey = crypto.createHash("sha256").update(`midtrans|${body.order_id}|${body.transaction_status}|${body.status_code}|${body.transaction_time ?? ""}|${body.settlement_time ?? ""}`).digest("hex");
    const known = db.prepare("SELECT processed_at FROM payment_events WHERE event_key = ?").get(eventKey);
    if (known?.processed_at) return { status: 200, body: { duplicate: true } };
    if (!known) {
      db.prepare("INSERT OR IGNORE INTO payment_events (payment_id, event_key, provider, payload, received_at) VALUES (?, ?, 'midtrans', ?, ?)").run(payment.id, eventKey, rawBody.slice(0, 20_000), iso());
    }

    // Never trust the notification itself: ask Midtrans what the transaction really looks like.
    let st;
    try {
      st = await midtrans.status(body.order_id);
    } catch (err) {
      log.warn("webhook: status re-check failed, asking Midtrans to retry", { order_id: body.order_id, err });
      return { status: 503, body: { error: "status_check_failed" } };
    }
    const result = tx(db, () => {
      const r = applyGatewayState(payment.id, st, "webhook");
      db.prepare("UPDATE payment_events SET processed_at = ?, result = ? WHERE event_key = ?").run(iso(), r, eventKey);
      return r;
    });
    log.info("webhook processed", { order_id: body.order_id, notified: body.transaction_status, result });
    return { status: 200, body: { ok: true, result } };
  }

  /** Background job: catch payments whose notification never arrived, then expire what is really overdue. */
  async function expireDue() {
    const overdue = db.prepare("SELECT * FROM payments WHERE status = 'pending' AND expires_at < ?").all(iso());
    for (const p of overdue) {
      if (p.provider === "midtrans" && midtrans && p.gateway_order_id) {
        await refresh(p.id); // it may have been paid and the notification lost
        if (getPayment(p.id).status !== "pending") continue;
        let cancelled = false;
        try {
          cancelled = await midtrans.cancel(p.gateway_order_id);
        } catch (err) {
          log.warn("expiry: gateway cancel failed", { payment: p.id, err });
        }
        if (!cancelled) {
          await refresh(p.id); // cancel refused: perhaps it was settled in the meantime
          if (getPayment(p.id).status !== "pending") continue;
        }
      }
      tx(db, () => {
        const fresh = getPayment(p.id);
        if (fresh.status !== "pending") return;
        db.prepare("UPDATE payments SET status = 'expired', updated_at = ? WHERE id = ?").run(iso(), fresh.id);
        const order = orders.getById(db, fresh.order_id);
        if (order.status === "pending_payment" && !activePaymentOf(order.id)) orders.transition(db, order.id, "cancelled", { actor: "system", now: now(), reason: "Batas waktu pembayaran habis" });
      });
    }
    // Orders that never got a working payment (for example the gateway was down) must not hold stock forever.
    const stale = db
      .prepare("SELECT id FROM orders WHERE status = 'pending_payment' AND payment_expires_at < ? AND NOT EXISTS (SELECT 1 FROM payments WHERE order_id = orders.id AND status IN ('pending','awaiting_verification'))")
      .all(iso());
    for (const o of stale) tx(db, () => orders.getById(db, o.id).status === "pending_payment" && orders.transition(db, o.id, "cancelled", { actor: "system", now: now(), reason: "Batas waktu pembayaran habis" }));
    return { checked: overdue.length, closedWithoutPayment: stale.length };
  }

  /** Customer cancels an unpaid order. */
  async function cancelUnpaidOrder(orderId, actor = "customer") {
    const order = orders.getById(db, orderId);
    if (order.status !== "pending_payment") throw conflict("order_not_cancellable", "Pesanan ini tidak dapat dibatalkan lagi. Hubungi kami lewat WhatsApp.");
    await cancelOpenPayments(order, "Dibatalkan");
    return tx(db, () => orders.transition(db, orderId, "cancelled", { actor, now: now(), reason: actor === "customer" ? "Dibatalkan oleh pelanggan" : "Dibatalkan oleh admin" }));
  }

  /* ------------------------------ manual transfer proofs ------------------------------ */
  function saveProof(order, dataBase64) {
    if (!["pending_payment", "payment_verification"].includes(order.status)) throw conflict("order_not_payable", "Pesanan ini tidak menerima bukti pembayaran lagi.");
    const payment = db.prepare("SELECT * FROM payments WHERE order_id = ? AND provider = 'manual' AND status IN ('pending','awaiting_verification') ORDER BY id DESC LIMIT 1").get(order.id);
    if (!payment) throw conflict("no_manual_payment", "Pesanan ini tidak memakai transfer bank manual.");
    if (db.prepare("SELECT COUNT(*) AS n FROM payment_proofs WHERE order_id = ?").get(order.id).n >= MAX_PROOFS_PER_ORDER) throw conflict("too_many_proofs", "Jumlah unggahan sudah mencapai batas. Hubungi kami lewat WhatsApp.");
    if (typeof dataBase64 !== "string" || dataBase64.length > Math.ceil((MAX_PROOF_BYTES * 4) / 3) + 8 || !/^[A-Za-z0-9+/]+={0,2}$/.test(dataBase64)) throw badRequest("invalid_file", "File tidak valid atau terlalu besar (maksimal 3 MB).", { field: "file" });
    const buffer = Buffer.from(dataBase64, "base64");
    if (buffer.length < 200 || buffer.length > MAX_PROOF_BYTES) throw badRequest("invalid_file", "File tidak valid atau terlalu besar (maksimal 3 MB).", { field: "file" });
    const type = sniffImage(buffer);
    if (!type) throw badRequest("invalid_file", "Format file harus JPG, PNG, WebP atau PDF.", { field: "file" });

    const dir = path.join(cfg.dataDir, "uploads", "proofs");
    fs.mkdirSync(dir, { recursive: true });
    const name = `${order.code}-${crypto.randomBytes(8).toString("hex")}.${type.ext}`;
    fs.writeFileSync(path.join(dir, name), buffer, { flag: "wx" });
    const at = iso();
    tx(db, () => {
      db.prepare("INSERT INTO payment_proofs (order_id, payment_id, file, mime, size, uploaded_at) VALUES (?, ?, ?, ?, ?, ?)").run(order.id, payment.id, name, type.mime, buffer.length, at);
      db.prepare("UPDATE payments SET status = 'awaiting_verification', updated_at = ? WHERE id = ?").run(at, payment.id);
      if (order.status === "pending_payment") orders.transition(db, order.id, "payment_verification", { actor: "customer", now: now(), note: "Bukti pembayaran diunggah" });
      else orders.addEvent(db, order.id, "proof_uploaded", { actor: "customer", note: "Bukti pembayaran tambahan diunggah" }, at);
    });
    return { name, mime: type.mime, size: buffer.length };
  }

  /** Admin decision on a manual transfer proof. */
  function reviewProof(proofId, verdict, admin, note) {
    return tx(db, () => {
      const proof = db.prepare("SELECT * FROM payment_proofs WHERE id = ?").get(proofId);
      if (!proof) throw notFound("Bukti pembayaran tidak ditemukan.");
      if (proof.verdict !== "pending") throw conflict("already_reviewed", "Bukti pembayaran ini sudah diperiksa.");
      const order = orders.getById(db, proof.order_id);
      const payment = getPayment(proof.payment_id);
      const at = iso();
      db.prepare("UPDATE payment_proofs SET verdict = ?, verdict_by = ?, verdict_at = ?, note = ? WHERE id = ?").run(verdict, admin.id, at, note ?? null, proofId);
      if (verdict === "approved") {
        if (payment.provider !== "manual") throw conflict("not_manual", "Hanya pembayaran manual yang dapat disetujui di sini.");
        return orders.applyPaid(db, order.id, payment.id, { now: now(), actor: admin.username, source: "transfer manual" });
      }
      db.prepare("UPDATE payments SET status = 'pending', updated_at = ? WHERE id = ? AND status = 'awaiting_verification'").run(at, payment.id);
      if (order.status === "payment_verification") orders.transition(db, order.id, "pending_payment", { actor: admin.username, now: now(), note: note ? `Bukti ditolak: ${note}` : "Bukti pembayaran ditolak" });
      return { changed: true, outcome: "rejected" };
    });
  }

  /** What the customer sees about the current payment (never raw gateway data). */
  function paymentView(order, payment, settings) {
    if (!payment) return null;
    const method = METHODS[payment.method];
    const view = {
      id: payment.id,
      method: payment.method,
      label: method?.label ?? payment.method,
      kind: method?.kind,
      status: payment.status,
      amount: payment.amount,
      expiresAt: payment.expires_at,
      hint: method?.hint ?? null,
      error: payment.status === "failed" ? payment.error : null,
    };
    if (method?.kind === "va") Object.assign(view, { vaBank: payment.va_bank?.toUpperCase() ?? null, vaNumber: payment.va_number });
    // No token in the address: the page fetches the image with the X-Order-Token header, so the token never lands in access logs.
    if (method?.kind === "qr") view.qr = { available: Boolean(payment.qr_url), imageUrl: `/api/orders/${order.code}/qr` };
    if (method?.kind === "manual") {
      view.manual = { bankName: settings.bank_name, accountNumber: settings.bank_account_number, accountHolder: settings.bank_account_holder };
      view.proofs = db.prepare("SELECT uploaded_at, verdict FROM payment_proofs WHERE payment_id = ? ORDER BY id").all(payment.id).map((r) => ({ uploadedAt: r.uploaded_at, verdict: r.verdict }));
    }
    return view;
  }

  return { start, refresh, handleMidtransNotification, expireDue, cancelUnpaidOrder, cancelOpenPayments, saveProof, reviewProof, paymentView, activePaymentOf, latestPaymentOf, getPayment };
}

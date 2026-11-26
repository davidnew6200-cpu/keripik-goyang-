// Midtrans Core API adapter (server to server only). Written against Midtrans' documentation as read on 2026-11-06:
//   Base URL     https://api.sandbox.midtrans.com | https://api.midtrans.com
//   Auth         HTTP Basic, the server key as username and an empty password
//   Charge       POST /v2/charge   (qris with acquirer gopay, or bank_transfer with bank bca|bni|bri)
//   Status       GET  /v2/{order_id}/status        Cancel  POST /v2/{order_id}/cancel
//   Webhook      signature_key = SHA512(order_id + status_code + gross_amount + server key), hex
// It has NOT been run against the live Midtrans sandbox (that needs the owner's keys): see docs/TEST-REPORT.md.
import crypto from "node:crypto";

export class GatewayError extends Error {
  constructor(message, { status = null, body = null, retryable = false, cause } = {}) {
    super(message, { cause });
    this.name = "GatewayError";
    this.status = status;
    this.body = body;
    this.retryable = retryable;
  }
}

/** Maps Midtrans' transaction_status (plus status_code and fraud_status) to one of our states. */
export function mapState({ transaction_status: ts, status_code: code, fraud_status: fraud }) {
  switch (ts) {
    case "settlement":
    case "capture":
      if (fraud === "deny") return "failed";
      if (fraud === "challenge") return "challenge";
      return String(code) === "200" ? "paid" : "pending";
    case "pending":
    case "authorize":
      return "pending";
    case "expire":
      return "expired";
    case "cancel":
      return "cancelled";
    case "deny":
    case "failure":
      return "failed";
    case "refund":
      return "refunded";
    case "partial_refund":
      return "partial_refund";
    case "chargeback":
    case "partial_chargeback":
      return "chargeback";
    default:
      return "unknown";
  }
}

/** Midtrans times look like "2023-06-29 15:15:58" in WIB (GMT+7). */
export function parseWib(text) {
  if (!text) return null;
  const d = new Date(`${String(text).replace(" ", "T")}+07:00`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

const isSuccessCode = (code) => /^2\d\d$/.test(String(code));

export function createMidtrans({ serverKey, baseUrl, timeoutMs = 15000, fetchImpl = fetch }) {
  const authorization = `Basic ${Buffer.from(`${serverKey}:`).toString("base64")}`;
  const origin = new URL(baseUrl).origin;

  async function call(method, path, body) {
    let res;
    try {
      res = await fetchImpl(`${baseUrl}${path}`, {
        method,
        headers: { Accept: "application/json", "Content-Type": "application/json", Authorization: authorization },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (cause) {
      throw new GatewayError("Gateway pembayaran tidak dapat dihubungi.", { retryable: true, cause });
    }
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    if (!json) throw new GatewayError(`Respons gateway tidak valid (HTTP ${res.status}).`, { status: res.status, retryable: res.status >= 500 });
    return { http: res.status, body: json };
  }

  /** Creates a charge. method: { kind: 'qr' | 'va', bank? }. */
  async function charge({ gatewayOrderId, amount, method, expiryMinutes }) {
    const payload = {
      transaction_details: { order_id: gatewayOrderId, gross_amount: amount },
      ...(method.kind === "qr" ? { payment_type: "qris", qris: { acquirer: "gopay" } } : { payment_type: "bank_transfer", bank_transfer: { bank: method.bank } }),
    };
    if (expiryMinutes) payload.custom_expiry = { expiry_duration: expiryMinutes, unit: "minute" };

    let r = await call("POST", "/v2/charge", payload);
    // If Midtrans refuses custom_expiry for this method, retry once without it; our own expiry job still cancels on time.
    if (!isSuccessCode(r.body.status_code) && payload.custom_expiry && /expiry/i.test(`${r.body.status_message} ${JSON.stringify(r.body.validation_messages ?? "")}`)) {
      delete payload.custom_expiry;
      r = await call("POST", "/v2/charge", payload);
    }
    const b = r.body;
    if (!isSuccessCode(b.status_code)) {
      throw new GatewayError(b.status_message || "Gateway menolak transaksi.", { status: r.http, body: { status_code: b.status_code, status_message: b.status_message }, retryable: false });
    }
    const va = Array.isArray(b.va_numbers) ? b.va_numbers[0] : null;
    const qrAction = Array.isArray(b.actions) ? b.actions.find((a) => a.name === "generate-qr-code-v2") ?? b.actions.find((a) => a.name === "generate-qr-code") : null;
    if (method.kind === "va" && !va?.va_number) throw new GatewayError("Gateway tidak mengembalikan nomor virtual account.", { body: { status_code: b.status_code } });
    if (method.kind === "qr" && !qrAction?.url) throw new GatewayError("Gateway tidak mengembalikan kode QR.", { body: { status_code: b.status_code } });
    return {
      transactionId: b.transaction_id ?? null,
      vaBank: va?.bank ?? null,
      vaNumber: va?.va_number ?? null,
      qrUrl: qrAction?.url ?? null,
      expiresAt: parseWib(b.expiry_time),
      raw: b,
    };
  }

  /** The truth about a transaction, straight from Midtrans. */
  async function status(gatewayOrderId) {
    const r = await call("GET", `/v2/${encodeURIComponent(gatewayOrderId)}/status`);
    const b = r.body;
    if (String(b.status_code) === "404") throw new GatewayError("Transaksi tidak ditemukan di gateway.", { status: 404, body: { status_code: "404" } });
    if (!b.transaction_status) throw new GatewayError(b.status_message || "Status transaksi tidak tersedia.", { status: r.http, body: { status_code: b.status_code } });
    return normalize(b);
  }

  /** Cancels a pending transaction. Returns false if Midtrans says it can no longer be changed (already paid or expired). */
  async function cancel(gatewayOrderId) {
    const r = await call("POST", `/v2/${encodeURIComponent(gatewayOrderId)}/cancel`);
    return isSuccessCode(r.body.status_code);
  }

  function normalize(b) {
    return {
      state: mapState(b),
      transactionStatus: b.transaction_status,
      statusCode: String(b.status_code),
      fraudStatus: b.fraud_status ?? null,
      grossAmount: Math.round(Number(b.gross_amount)),
      grossAmountText: String(b.gross_amount),
      transactionId: b.transaction_id ?? null,
      expiresAt: parseWib(b.expiry_time),
      raw: b,
    };
  }

  /** Constant-time check of the notification's signature_key. */
  function verifySignature(body) {
    if (!body || typeof body.signature_key !== "string") return false;
    const expected = crypto.createHash("sha512").update(`${body.order_id}${body.status_code}${body.gross_amount}${serverKey}`).digest();
    if (!/^[0-9a-f]{128}$/i.test(body.signature_key)) return false;
    return crypto.timingSafeEqual(expected, Buffer.from(body.signature_key, "hex"));
  }

  /** Fetches the QR image on behalf of the browser. Only addresses on the Midtrans host are ever fetched. */
  async function qrImage(url) {
    if (new URL(url).origin !== origin) throw new GatewayError("Alamat QR tidak dikenal.");
    let res;
    try {
      res = await fetchImpl(url, { headers: { Authorization: authorization, Accept: "image/png,image/*" }, signal: AbortSignal.timeout(timeoutMs) });
    } catch (cause) {
      throw new GatewayError("Kode QR tidak dapat diambil.", { retryable: true, cause });
    }
    if (!res.ok) throw new GatewayError(`Kode QR tidak dapat diambil (HTTP ${res.status}).`, { status: res.status });
    const type = res.headers.get("content-type") || "";
    if (!/^image\//.test(type)) throw new GatewayError("Respons QR bukan gambar.");
    return { buffer: Buffer.from(await res.arrayBuffer()), contentType: type };
  }

  return { charge, status, cancel, verifySignature, qrImage, normalize };
}

// A local stand-in for the Midtrans Core API, used by the automated tests and by `npm run demo`.
// It follows Midtrans' documentation (read 2026-11-06) for: POST /v2/charge (qris, bank_transfer), GET /v2/{id}/status,
// POST /v2/{id}/cancel, the QR image URLs, Basic authentication, order id uniqueness, the documented amount limits and
// the signed HTTP notification (signature_key = SHA512(order_id + status_code + gross_amount + server key)).
// It is NOT Midtrans: passing against it proves our code follows the documented contract, nothing more.
import http from "node:http";
import crypto from "node:crypto";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const wib = (d = new Date()) => new Date(d.getTime() + 7 * 3_600_000).toISOString().slice(0, 19).replace("T", " ");

const STATUS_CODE = { pending: "201", settlement: "200", expire: "407", cancel: "200", deny: "202", refund: "200", partial_refund: "200", capture: "200" };

export async function startMockMidtrans({ serverKey }) {
  const txs = new Map(); // gateway order id -> transaction
  const calls = []; // every API request, for assertions
  const behavior = { chargeFailure: null, statusFailure: false, rejectCustomExpiry: false, qrFailure: false };
  const mock = { calls, behavior, txs, webhookUrl: null, serverKey };

  const auth = (req) => req.headers.authorization === `Basic ${Buffer.from(`${serverKey}:`).toString("base64")}`;
  const send = (res, http_status, body) => {
    const text = JSON.stringify(body);
    res.writeHead(http_status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) });
    res.end(text);
  };
  const readJson = async (req) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const t = Buffer.concat(chunks).toString("utf8");
    return t ? JSON.parse(t) : null;
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    const record = { method: req.method, path: url.pathname, authorized: auth(req) };
    calls.push(record);
    try {
      if (!record.authorized) return send(res, 401, { status_code: "401", status_message: "Unauthorized" });

      if (req.method === "POST" && url.pathname === "/v2/charge") {
        const body = await readJson(req);
        record.body = body;
        if (behavior.chargeFailure) return send(res, 200, { status_code: behavior.chargeFailure, status_message: "Simulated gateway failure" });
        if (behavior.rejectCustomExpiry && body.custom_expiry) return send(res, 200, { status_code: "400", status_message: "custom_expiry is not accepted for this payment type", validation_messages: ["custom_expiry"] });
        const id = body?.transaction_details?.order_id;
        const amount = body?.transaction_details?.gross_amount;
        if (!id || !Number.isInteger(amount) || amount < 1) return send(res, 200, { status_code: "400", status_message: "Validation error", validation_messages: ["transaction_details.gross_amount must be an integer"] });
        if (txs.has(id)) return send(res, 200, { status_code: "406", status_message: "The requested order_id has been used" });
        const type = body.payment_type;
        const base = { transaction_id: crypto.randomUUID(), order_id: id, merchant_id: "G000000000", gross_amount: `${amount}.00`, currency: "IDR", payment_type: type, transaction_time: wib(), transaction_status: "pending", fraud_status: "accept" };
        let reply;
        if (type === "qris") {
          if (amount > 10_000_000) return send(res, 200, { status_code: "400", status_message: "Amount exceeds the QRIS maximum" });
          if (body.qris?.acquirer !== "gopay") return send(res, 200, { status_code: "400", status_message: "qris.acquirer is required" });
          reply = {
            status_code: "201", status_message: "QRIS transaction is created", ...base, acquirer: "gopay",
            actions: [
              { name: "generate-qr-code", method: "GET", url: `${mock.url}/v2/qris/${base.transaction_id}/qr-code` },
              { name: "generate-qr-code-v2", method: "GET", url: `${mock.url}/v4/qris/${base.transaction_id}/qr-code` },
            ],
          };
        } else if (type === "bank_transfer") {
          const bank = body.bank_transfer?.bank;
          if (!["bca", "bni", "bri"].includes(bank)) return send(res, 200, { status_code: "400", status_message: "Unsupported bank" });
          if (bank === "bca" && amount < 10_000) return send(res, 200, { status_code: "400", status_message: "Minimum amount for BCA virtual account is 10000" });
          reply = { status_code: "201", status_message: "Success, Bank Transfer transaction is created", ...base, va_numbers: [{ bank, va_number: `8${String(Math.floor(Math.random() * 1e14)).padStart(14, "0")}` }], fraud_status: "accept" };
        } else return send(res, 200, { status_code: "400", status_message: "Unsupported payment type" });
        txs.set(id, { ...reply, expiry: body.custom_expiry ?? null, amount });
        return send(res, 201, reply);
      }

      const m = /^\/v2\/([^/]+)\/(status|cancel)$/.exec(url.pathname);
      if (m) {
        const t = txs.get(decodeURIComponent(m[1]));
        if (!t) return send(res, 200, { status_code: "404", status_message: "Transaction doesn't exist." });
        if (m[2] === "status" && req.method === "GET") {
          if (behavior.statusFailure) return send(res, 500, { status_code: "500", status_message: "Internal error" });
          return send(res, 200, statusBody(t));
        }
        if (m[2] === "cancel" && req.method === "POST") {
          if (t.transaction_status !== "pending") return send(res, 200, { status_code: "412", status_message: "Merchant cannot modify the status of the transaction" });
          t.transaction_status = "cancel";
          return send(res, 200, { ...statusBody(t), status_code: "200", status_message: "Success, transaction is canceled" });
        }
      }

      const q = /^\/v[24]\/qris\/([^/]+)\/qr-code$/.exec(url.pathname);
      if (q && req.method === "GET") {
        if (behavior.qrFailure) return send(res, 404, { status_code: "404" });
        res.writeHead(200, { "Content-Type": "image/png", "Content-Length": PNG.length });
        return res.end(PNG);
      }
      return send(res, 404, { status_code: "404", status_message: "Not found" });
    } catch (error) {
      return send(res, 400, { status_code: "400", status_message: String(error.message) });
    }
  });

  function statusBody(t) {
    return {
      status_code: STATUS_CODE[t.transaction_status] ?? "200",
      status_message: "Success, transaction found",
      transaction_id: t.transaction_id,
      order_id: t.order_id,
      gross_amount: t.gross_amount,
      payment_type: t.payment_type,
      transaction_time: t.transaction_time,
      transaction_status: t.transaction_status,
      fraud_status: t.fraud_status,
      merchant_id: t.merchant_id,
      currency: "IDR",
      ...(t.settlement_time ? { settlement_time: t.settlement_time } : {}),
    };
  }

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  mock.url = `http://127.0.0.1:${server.address().port}`;

  /* ---- test controls (not Midtrans endpoints) ---- */
  const get = (id) => {
    const t = txs.get(id);
    if (!t) throw new Error(`mock: no transaction ${id}`);
    return t;
  };
  mock.setStatus = (id, status, extra = {}) => Object.assign(get(id), { transaction_status: status, ...(status === "settlement" ? { settlement_time: wib() } : {}), ...extra });
  mock.settle = (id) => mock.setStatus(id, "settlement");
  mock.expire = (id) => mock.setStatus(id, "expire");
  mock.deny = (id) => mock.setStatus(id, "deny");
  mock.refund = (id) => mock.setStatus(id, "refund");
  mock.lastGatewayId = () => [...txs.keys()].at(-1);
  mock.chargeCalls = () => calls.filter((c) => c.path === "/v2/charge");

  /** The signed notification Midtrans would send. Options let tests tamper with it. */
  mock.notificationBody = (id, { signature, statusOverride, amountOverride, statusCode } = {}) => {
    const t = get(id);
    const status = statusOverride ?? t.transaction_status;
    const code = statusCode ?? STATUS_CODE[status] ?? "200";
    const gross = amountOverride ?? t.gross_amount;
    const sig = signature ?? crypto.createHash("sha512").update(`${id}${code}${gross}${serverKey}`).digest("hex");
    return { transaction_time: t.transaction_time, transaction_status: status, transaction_id: t.transaction_id, status_message: "midtrans payment notification", status_code: code, signature_key: sig, payment_type: t.payment_type, order_id: id, merchant_id: t.merchant_id, gross_amount: gross, fraud_status: t.fraud_status, currency: "IDR", ...(t.settlement_time ? { settlement_time: t.settlement_time } : {}) };
  };
  mock.notify = async (id, options) => {
    const res = await fetch(mock.webhookUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(mock.notificationBody(id, options)) });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  mock.close = () => new Promise((resolve) => (server.closeAllConnections?.(), server.close(resolve)));
  return mock;
}

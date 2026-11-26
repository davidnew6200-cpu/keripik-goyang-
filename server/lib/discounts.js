// Discount codes. Always evaluated on the server; the browser only sends the code text.
import * as V from "./validate.js";
import { badRequest } from "./errors.js";

export const normalizeCode = (code) => String(code ?? "").trim().toUpperCase();

/**
 * Checks a code against the current basket. Returns { ok: true, code, type, amount, shippingDiscount, description }
 * or { ok: false, reason } with a message that is safe to show to the shopper.
 */
export function evaluate(db, rawCode, { subtotal, shippingFee, now }) {
  const code = normalizeCode(rawCode);
  if (!code) return { ok: false, reason: "Kode diskon kosong." };
  const row = db.prepare("SELECT * FROM discount_codes WHERE code = ?").get(code);
  if (!row || !row.enabled) return { ok: false, reason: "Kode diskon tidak dikenal." };
  const at = now.toISOString();
  if (row.starts_at && at < row.starts_at) return { ok: false, reason: "Kode diskon belum berlaku." };
  if (row.ends_at && at > row.ends_at) return { ok: false, reason: "Kode diskon sudah berakhir." };
  if (row.max_uses != null && row.uses >= row.max_uses) return { ok: false, reason: "Kode diskon sudah habis dipakai." };
  if (subtotal < row.min_subtotal) return { ok: false, reason: `Belanja minimum untuk kode ini Rp ${row.min_subtotal.toLocaleString("id-ID")}.` };

  let amount = 0;
  let shippingDiscount = 0;
  if (row.type === "percent") {
    amount = Math.floor((subtotal * row.value) / 100);
    if (row.max_discount != null) amount = Math.min(amount, row.max_discount);
  } else if (row.type === "amount") {
    amount = row.value;
  } else if (row.type === "free_shipping") {
    shippingDiscount = shippingFee ?? 0;
  }
  amount = Math.min(amount, subtotal);
  if (amount <= 0 && shippingDiscount <= 0 && row.type !== "free_shipping") return { ok: false, reason: "Kode diskon tidak memberi potongan untuk belanja ini." };
  return { ok: true, code, type: row.type, amount, shippingDiscount, description: row.description };
}

/** Counts one use. Must run inside the order transaction so two shoppers cannot both take the last use. */
export function redeem(db, code) {
  const res = db.prepare("UPDATE discount_codes SET uses = uses + 1 WHERE code = ? AND enabled = 1 AND (max_uses IS NULL OR uses < max_uses)").run(code);
  return res.changes === 1;
}

export function validateCodeInput(body) {
  const b = V.obj(body, "code");
  const type = V.oneOf(b.type, "type", ["percent", "amount", "free_shipping"]);
  const code = V.str(b.code, "code", { max: 30, pattern: /^[A-Za-z0-9_-]{3,30}$/, label: "Kode" }).toUpperCase();
  const value = type === "free_shipping" ? 0 : V.int(b.value, "value", { min: 1, max: type === "percent" ? 100 : 100_000_000, label: "Nilai" });
  const starts = V.str(b.startsAt, "startsAt", { max: 40, optional: true });
  const ends = V.str(b.endsAt, "endsAt", { max: 40, optional: true });
  for (const [name, v] of [["startsAt", starts], ["endsAt", ends]]) if (v && Number.isNaN(Date.parse(v))) throw badRequest("invalid_field", "Tanggal tidak valid.", { field: name });
  if (starts && ends && Date.parse(ends) <= Date.parse(starts)) throw badRequest("invalid_field", "Tanggal berakhir harus setelah tanggal mulai.", { field: "endsAt" });
  return {
    code,
    type,
    value,
    max_discount: V.int(b.maxDiscount, "maxDiscount", { min: 1, max: 100_000_000, optional: true }),
    min_subtotal: V.int(b.minSubtotal ?? 0, "minSubtotal", { min: 0, max: 100_000_000 }),
    max_uses: V.int(b.maxUses, "maxUses", { min: 1, max: 1_000_000, optional: true }),
    starts_at: starts ? new Date(starts).toISOString() : null,
    ends_at: ends ? new Date(ends).toISOString() : null,
    enabled: V.bool(b.enabled ?? true, "enabled") ? 1 : 0,
    description: V.str(b.description, "description", { max: 120, optional: true }),
  };
}

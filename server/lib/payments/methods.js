// The payment methods the shop can offer, and the rule for when each one is really available.
// A method appears at checkout only if the owner enabled it AND it can actually work (gateway key present, or bank
// account details filled in for manual transfer) AND the amount is inside the provider's limits.
// Limits are from Midtrans' documentation (checked 2026-11-06): QRIS 1 to 10,000,000; BCA VA from 10,000.
export const METHODS = {
  qris: {
    id: "qris",
    label: "QRIS",
    kind: "qr",
    provider: "midtrans",
    min: 1,
    max: 10_000_000,
    expirySetting: "expiry_qris_min",
    hint: "Bayar dengan aplikasi e-wallet atau mobile banking apa pun yang mendukung QRIS.",
  },
  bca_va: { id: "bca_va", label: "BCA Virtual Account", kind: "va", provider: "midtrans", bank: "bca", min: 10_000, max: 20_000_000_000, expirySetting: "expiry_va_min", hint: "Transfer lewat m-BCA, KlikBCA atau ATM BCA ke nomor virtual account." },
  bni_va: { id: "bni_va", label: "BNI Virtual Account", kind: "va", provider: "midtrans", bank: "bni", min: 1, max: 20_000_000_000, expirySetting: "expiry_va_min", hint: "Transfer ke nomor virtual account BNI." },
  bri_va: { id: "bri_va", label: "BRI Virtual Account", kind: "va", provider: "midtrans", bank: "bri", min: 1, max: 20_000_000_000, expirySetting: "expiry_va_min", hint: "Transfer ke nomor virtual account BRI." },
  manual_transfer: {
    id: "manual_transfer",
    label: "Transfer bank manual",
    kind: "manual",
    provider: "manual",
    min: 1,
    max: Infinity,
    expirySetting: "expiry_manual_min",
    hint: "Transfer ke rekening kami, lalu unggah bukti transfer. Pesanan diproses setelah kami memeriksa pembayaran.",
  },
};

/**
 * Every method with whether it is enabled and usable. If `amount` is given, amount limits are checked too.
 * `usable` is what checkout shows; `reason` explains a method that is enabled but cannot be used.
 */
export function methodStatus(cfg, settings, amount = null) {
  const gateway = Boolean(cfg.midtrans?.serverKey);
  return Object.values(METHODS).map((m) => {
    const enabled = Boolean(settings.payment_methods?.[m.id]);
    let reason = null;
    if (enabled) {
      if (m.provider === "midtrans" && !gateway) reason = "Gateway pembayaran belum dikonfigurasi di server.";
      else if (m.provider === "manual" && !(settings.bank_account_number && settings.bank_account_holder)) reason = "Rekening bank belum diisi.";
      else if (amount != null && amount < m.min) reason = `Minimum pembayaran Rp ${m.min.toLocaleString("id-ID")}.`;
      else if (amount != null && amount > m.max) reason = `Maksimum pembayaran Rp ${m.max.toLocaleString("id-ID")}.`;
    }
    return { ...m, max: Number.isFinite(m.max) ? m.max : null, enabled, usable: enabled && reason === null, reason };
  });
}

export const methodById = (id) => METHODS[id] ?? null;

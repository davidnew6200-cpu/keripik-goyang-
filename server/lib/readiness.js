// The go-live checklist. Ordering stays closed until every REQUIRED check passes, so the shop can never open with
// missing prices, no stock, no way to pay, no business identity or unreviewed policies.
import { methodStatus } from "./payments/methods.js";

export function computeReadiness(db, cfg, settings, catalog) {
  const checks = [];
  const add = (id, label, ok, detail, required = true) => checks.push({ id, label, ok: Boolean(ok), detail: detail ?? null, required });

  const enabledProducts = catalog.products.filter((p) => p.enabled);
  const unpriced = enabledProducts.filter((p) => p.price == null).map((p) => p.name);
  add("prices", "Harga produk satuan sudah diisi", enabledProducts.length > 0 && unpriced.length === 0, unpriced.length ? `Belum ada harga: ${unpriced.join(", ")}` : enabledProducts.length ? null : "Tidak ada produk aktif");

  const withStock = enabledProducts.filter((p) => p.available > 0);
  add("stock", "Stok produk sudah diisi", withStock.length > 0, withStock.length ? null : "Semua produk aktif stoknya 0");

  const pricedBundles = catalog.bundles.filter((b) => b.enabled && b.compositions.some((c) => c.sellable && c.price != null));
  add("bundles", "Harga atau diskon bundling sudah diisi", pricedBundles.length > 0, pricedBundles.length ? null : "Belum ada bundling yang punya harga (pembelian satuan tetap bisa dibuka)", false);
  const badComps = catalog.bundles.flatMap((b) => b.compositions.filter((c) => c.problem).map((c) => `${b.code}/${c.id}: ${c.problem}`));
  add("bundle_rules", "Aturan komposisi bundling konsisten", badComps.length === 0, badComps.join("; ") || null);

  const rates = db.prepare("SELECT COUNT(*) AS n FROM shipping_rates WHERE enabled = 1").get().n;
  add("shipping", "Tarif pengiriman sudah diisi", rates > 0, rates ? null : "Belum ada tarif pengiriman aktif");

  const methods = methodStatus(cfg, settings);
  const usable = methods.filter((m) => m.usable);
  const broken = methods.filter((m) => m.enabled && !m.usable).map((m) => `${m.label}: ${m.reason}`);
  add("payments", "Minimal satu metode pembayaran aktif dan bisa dipakai", usable.length > 0, usable.length ? (broken.length ? `Perlu diperbaiki: ${broken.join("; ")}` : null) : broken.join("; ") || "Belum ada metode pembayaran yang diaktifkan");

  add("identity", "Identitas usaha lengkap (nama, alamat, e-mail atau telepon)", (settings.legal_name || settings.store_name) && settings.address && (settings.email || settings.phone), "Isi alamat usaha dan minimal satu e-mail atau nomor telepon usaha.");
  add("whatsapp", "Nomor WhatsApp layanan pelanggan terisi", Boolean(settings.whatsapp), null);
  add(
    "policy_fields",
    "Isi kebijakan sudah diisi (waktu proses, jendela pengembalian, jendela laporan kerusakan, kebijakan refund, lama penyimpanan data)",
    settings.processing_time && settings.return_window_days != null && settings.damage_report_hours != null && settings.refund_policy && settings.data_retention,
    "Lengkapi di Pengaturan > Kebijakan.",
  );
  add("policies_approved", "Halaman kebijakan sudah ditinjau dan disetujui pemilik", settings.policies_approved, "Tinjau draf kebijakan (idealnya bersama ahli hukum) lalu setujui di Pengaturan.");
  const admins = db.prepare("SELECT COUNT(*) AS n FROM admin_users WHERE disabled = 0").get().n;
  add("admin", "Akun admin sudah dibuat", admins > 0, "Jalankan: npm run create-admin");
  if (cfg.production) add("https", "Alamat situs memakai HTTPS (PUBLIC_BASE_URL)", /^https:\/\//.test(cfg.baseUrl), "Atur PUBLIC_BASE_URL=https://domain-anda");
  if (cfg.ephemeralStorage) add("storage", "Data pesanan tersimpan permanen", false, "Hosting ini menghapus data (misalnya Vercel). Jalankan toko di server dengan penyimpanan permanen.");

  const ok = checks.filter((c) => c.required).every((c) => c.ok);
  return { ok, checks, orderingOpen: Boolean(settings.ordering_enabled && ok) };
}

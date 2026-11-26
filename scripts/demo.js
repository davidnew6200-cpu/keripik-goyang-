// npm run demo: the whole shop on your own computer, with SAMPLE data and a LOCAL fake payment gateway.
//
// Everything here is obviously fake (prices, bank account, address, policies are labelled "contoh") so a demo can never be
// mistaken for the real shop. Payments are simulated by a local mock of Midtrans: it settles a transaction and sends a
// SIGNED notification to the real webhook, so the real code path runs. No money or real order is ever involved.
// This script refuses to run in production, and the server refuses demo mode when NODE_ENV=production.
import fs from "node:fs";
import path from "node:path";
import { ROOT, loadConfig } from "../server/lib/config.js";
import { createContext } from "../server/context.js";
import { createServer } from "../server/app.js";
import { setSettings } from "../server/lib/settings.js";
import { createAdmin } from "../server/lib/auth.js";
import { createLogger } from "../server/lib/logger.js";
import { startMockMidtrans } from "../tests/helpers/mock-midtrans.js";

if (process.env.NODE_ENV === "production") {
  console.error("Refusing to run the demo with NODE_ENV=production.");
  process.exit(1);
}

const args = process.argv.slice(2);
const keep = args.includes("--keep");
const portArg = args.find((a) => a.startsWith("--port="));
const port = Number(portArg?.slice(7) || process.env.PORT || 3300);
const dataDir = path.resolve(process.env.DATA_DIR || path.join(ROOT, "data", "demo"));

export const DEMO_ADMIN = { owner: { username: "demo.owner", password: "Demo-Passw0rd!Contoh" }, staff: { username: "demo.staff", password: "Demo-Staff0!Contoh" } };
const DEMO_KEY = "SB-Mid-server-DEMO-ONLY-0000000000";

const fresh = !keep || !fs.existsSync(path.join(dataDir, "shop.db"));
if (fresh) fs.rmSync(dataDir, { recursive: true, force: true });
fs.mkdirSync(dataDir, { recursive: true });

const mock = await startMockMidtrans({ serverKey: DEMO_KEY });
const cfg = loadConfig({ NODE_ENV: "development", HOST: "127.0.0.1" }, { demo: true, dataDir, port, midtrans: { serverKey: DEMO_KEY, baseUrl: mock.url } });
const log = createLogger({ level: process.env.LOG_LEVEL || "warn" });
const app = createContext({ cfg, log });
app.demo = {
  // The local gateway settles (or expires, or declines) the transaction, then sends the same signed notification Midtrans would.
  async simulate(gatewayOrderId, action) {
    if (action === "paid") mock.settle(gatewayOrderId);
    else if (action === "expired") mock.expire(gatewayOrderId);
    else mock.deny(gatewayOrderId);
    await mock.notify(gatewayOrderId);
  },
};

if (fresh) {
  const { db } = app;
  db.prepare("UPDATE products SET price = 25000 WHERE sku = 'pedas-nampol'").run();
  db.prepare("UPDATE products SET price = 27000 WHERE sku = 'manis-ngegas'").run();
  db.prepare("UPDATE stock SET on_hand = 60, reserved = 0").run();
  db.prepare("UPDATE bundles SET price = 48000 WHERE code = 'duo'").run(); // regular 52,000
  db.prepare("UPDATE bundles SET discount_type = 'percent', discount_value = 8 WHERE code = 'trio'").run();
  db.prepare("UPDATE bundles SET discount_type = 'percent', discount_value = 12 WHERE code = 'family'").run();
  db.prepare("DELETE FROM shipping_rates").run();
  db.prepare("INSERT INTO shipping_rates (courier, service, province, base_fee, base_packs, extra_fee, eta_min_days, eta_max_days) VALUES ('Kurir Contoh', 'Reguler', '*', 15000, 2, 3000, 2, 5)").run();
  db.prepare("INSERT INTO shipping_rates (courier, service, province, base_fee, base_packs, extra_fee, eta_min_days, eta_max_days) VALUES ('Kurir Contoh', 'Kilat', 'Jawa Timur', 25000, 2, 4000, 1, 2)").run();
  db.prepare("INSERT INTO discount_codes (code, type, value, max_discount, min_subtotal, description) VALUES ('DEMO10', 'percent', 10, 10000, 40000, 'Diskon contoh 10%')").run();
  db.prepare("INSERT INTO discount_codes (code, type, value, description) VALUES ('ONGKIRDEMO', 'free_shipping', 0, 'Gratis ongkir contoh')").run();
  setSettings(db, {
    ordering_enabled: true,
    payment_methods: { qris: true, bca_va: true, bni_va: false, bri_va: false, manual_transfer: true },
    bank_name: "BCA",
    bank_account_number: "0000000000",
    bank_account_holder: "CONTOH - BUKAN REKENING NYATA",
    address: "Jl. Contoh No. 1, Kota Contoh (DATA DEMO)",
    email: "demo@contoh.test",
    business_hours: "Contoh: Senin sampai Jumat, 09.00 sampai 17.00",
    shipping_origin: "Kota Contoh",
    processing_time: "Contoh: 1 sampai 2 hari kerja setelah pembayaran",
    return_window_days: 3,
    damage_report_hours: 24,
    refund_policy: "TEKS CONTOH untuk demo, bukan kebijakan yang sebenarnya.",
    return_conditions: "TEKS CONTOH untuk demo, bukan kebijakan yang sebenarnya.",
    data_retention: "TEKS CONTOH untuk demo: lama penyimpanan data belum ditetapkan.",
    policies_approved: true,
    policies_updated: "contoh",
  });
  await createAdmin(db, { ...DEMO_ADMIN.owner, role: "owner" });
  await createAdmin(db, { ...DEMO_ADMIN.staff, role: "staff" });
}

const server = createServer(app);
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(port, "127.0.0.1", resolve);
});
mock.webhookUrl = `http://127.0.0.1:${port}/api/webhooks/midtrans`;

const timer = setInterval(() => app.payments.expireDue().catch(() => {}), 30_000);
timer.unref();

const line = "=".repeat(74);
console.log(`\n${line}\n  MODE DEMO: data contoh dan gateway pembayaran palsu. Tidak ada uang atau pesanan nyata.\n${line}`);
console.log(`  Toko        http://127.0.0.1:${port}/`);
console.log(`  Admin       http://127.0.0.1:${port}/admin/`);
console.log(`  Login admin ${DEMO_ADMIN.owner.username} (pemilik) atau ${DEMO_ADMIN.staff.username} (staf); kata sandi ada di scripts/demo.js`);
console.log(`  Kode diskon DEMO10, ONGKIRDEMO`);
console.log(`  Bayar       di halaman pesanan, tombol "Simulasi" (hanya muncul di mode demo)`);
console.log(`  Data        ${dataDir}${keep ? " (dipertahankan)" : " (dibuat ulang tiap dijalankan; pakai --keep untuk mempertahankan)"}`);
console.log(`${line}\n  Tekan Ctrl+C untuk berhenti.\n`);

function stop() {
  clearInterval(timer);
  server.close(() => {
    app.db.close();
    mock.close().finally(() => process.exit(0));
  });
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

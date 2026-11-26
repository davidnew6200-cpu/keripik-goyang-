// Command line tools:  node server/cli.js <command>
//   create-admin   create an administrator (asks for the password; nothing is shown on screen)
//   set-password   change an administrator's password
//   backup         copy the database and the uploaded payment proofs into data/backups/
//   status         show the go-live checklist
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { loadEnvFile, loadConfig } from "./lib/config.js";
import { openDb } from "./lib/db.js";
import { createAdmin, setPassword } from "./lib/auth.js";
import { getSettings } from "./lib/settings.js";
import { loadCatalog } from "./lib/catalog.js";
import { computeReadiness } from "./lib/readiness.js";

loadEnvFile();
const cfg = loadConfig();
const dbFile = path.join(cfg.dataDir, "shop.db");

function ask(question, { hidden = false } = {}) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      rl._writeToOutput = (s) => {
        if (s.includes(question)) process.stdout.write(s);
      };
    }
    rl.question(question, (answer) => {
      rl.close();
      if (hidden) process.stdout.write("\n");
      resolve(answer);
    });
  });
}

const [, , command] = process.argv;
const db = openDb(dbFile);

try {
  if (command === "create-admin" || command === "set-password") {
    const username = process.env.ADMIN_USERNAME || (await ask("Nama pengguna: "));
    const password = process.env.ADMIN_PASSWORD || (await ask("Kata sandi (minimal 10 karakter): ", { hidden: true }));
    if (command === "create-admin") {
      const role = process.env.ADMIN_ROLE || "owner";
      const name = await createAdmin(db, { username, password, role });
      console.log(`Admin "${name}" (${role}) dibuat. Masuk di /admin`);
    } else {
      await setPassword(db, username, password);
      console.log("Kata sandi diganti. Semua sesi pengguna ini ditutup.");
    }
  } else if (command === "backup") {
    const stamp = new Date().toISOString().replace(/[:T]/g, "-").slice(0, 16);
    const dir = path.join(cfg.dataDir, "backups", stamp);
    fs.mkdirSync(dir, { recursive: true });
    db.prepare("VACUUM INTO ?").run(path.join(dir, "shop.db"));
    const uploads = path.join(cfg.dataDir, "uploads");
    if (fs.existsSync(uploads)) fs.cpSync(uploads, path.join(dir, "uploads"), { recursive: true });
    console.log(`Cadangan disimpan di ${dir}`);
    console.log("Salin folder ini ke tempat yang aman di luar server (misalnya penyimpanan cloud).");
  } else if (command === "status") {
    const r = computeReadiness(db, cfg, getSettings(db), loadCatalog(db));
    for (const c of r.checks) console.log(`${c.ok ? "OK     " : c.required ? "BELUM  " : "saran  "} ${c.label}${c.ok || !c.detail ? "" : `  (${c.detail})`}`);
    console.log(r.ok ? "\nSemua syarat wajib terpenuhi." : "\nMasih ada syarat wajib yang belum terpenuhi.");
  } else {
    console.log("Perintah: create-admin | set-password | backup | status");
    process.exitCode = 1;
  }
} catch (error) {
  console.error(`Gagal: ${error.message}`);
  process.exitCode = 1;
} finally {
  db.close();
}

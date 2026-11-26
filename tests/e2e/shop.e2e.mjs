// End-to-end tests in a real browser (Chrome, Edge or Chromium, headless). Run with: npm run test:e2e
// They start the demo shop (fake gateway, sample data) and a second, brand-new shop that is still closed, then use the
// pages the way a shopper and the owner would. Nothing is mocked in the browser: the real HTML, CSS, scripts and API run.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launch, findBrowser, sleep } from "./browser.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const NODE = process.execPath;
const OWNER = { username: "demo.owner", password: "Demo-Passw0rd!Contoh" };
const browserAvailable = Boolean(findBrowser());

const servers = [];
let open; // { base, dataDir }
let closed;

async function startServer(args, env) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "kg-e2e-data-"));
  const port = 3500 + Math.floor(Math.random() * 400);
  const child = spawn(NODE, ["--disable-warning=ExperimentalWarning", ...args(port)], { cwd: ROOT, env: { ...process.env, DATA_DIR: dataDir, LOG_LEVEL: "error", ...env(port) }, stdio: "ignore" });
  servers.push(child);
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i += 1) {
    try {
      if ((await fetch(`${base}/api/health`)).ok) return { base, dataDir, child };
    } catch {
      /* not up yet */
    }
    await sleep(150);
  }
  throw new Error("server did not start");
}

const countOrders = (dataDir) => {
  const db = new DatabaseSync(path.join(dataDir, "shop.db"), { readOnly: true });
  try {
    return db.prepare("SELECT COUNT(*) AS n FROM orders").get().n;
  } finally {
    db.close();
  }
};

/* -------------------------------------------------------------------- helpers that drive the pages */
async function emptyBrowserState(page) {
  await page.eval("localStorage.clear(); sessionStorage.clear(); true");
}

async function addOnHome(page, { sku, qty = 1 }) {
  await page.waitFor(`document.querySelectorAll('[data-buy-panel="${sku}"] .buybox').length === 1`, { label: `buy box for ${sku}` });
  for (let i = 1; i < qty; i += 1) await page.eval(`document.querySelector('[data-buy-panel="${sku}"] .qty__btn:last-of-type').click()`);
  await page.click(`[data-buy-panel="${sku}"] .buybox__actions .btn--primary`);
}

async function addBundle(page, { code, comp }) {
  await page.waitFor(`document.querySelectorAll('[data-bundle="${code}"]').length === 1`, { label: `bundle card ${code}` });
  if (comp) await page.click(`[data-bundle="${code}"] input[value="${comp}"]`);
  await page.click(`[data-bundle="${code}"] .bundle-card__actions .btn--primary`);
}

async function fillCheckout(page, { method = "qris" } = {}) {
  await page.waitFor("!!document.querySelector('#f-name')", { label: "checkout form" });
  await page.fill("#f-name", "Budi Santoso");
  await page.fill("#f-phone", "0812 3456 7890");
  await page.fill("#f-email", "budi@contoh.test");
  await page.fill("#f-line", "Jl. Mawar No. 5 RT 02 RW 03");
  await page.fill("#f-province", "Jawa Timur");
  await page.fill("#f-city", "Kota Surabaya");
  await page.fill("#f-district", "Gubeng");
  await page.fill("#f-postalCode", "60286");
  await page.waitFor("document.querySelectorAll('#shipping-card .opt__input').length >= 1 && /Total bayar\\s+Rp/.test(document.querySelector('.summary')?.innerText || '')", { label: "shipping options and a total" });
  await page.eval(`document.querySelector('#payment-card input[value="${method}"]').click()`);
  await page.eval("document.querySelector('#f-consent').click()");
}

async function submitAndConfirm(page) {
  await page.click(".co button[type=submit]");
  await page.waitFor("!!document.querySelector('.modal .btn--primary')", { label: "confirmation dialog" });
  await page.click(".modal .btn--primary");
}

const clickText = (page, text, scope = "button, a") =>
  page.eval(`(() => { const el = [...document.querySelectorAll(${JSON.stringify(scope)})].find((e) => e.textContent.trim() === ${JSON.stringify(text)} && !e.disabled); if (!el) throw new Error("no control with text ${text}"); el.click(); return true; })()`);

async function signInAdmin(page, base) {
  await page.goto(`${base}/admin/`);
  await page.waitFor("!!document.querySelector('#lg-user')", { label: "sign-in form" });
  await page.fill("#lg-user", OWNER.username);
  await page.fill("#lg-pass", OWNER.password);
  await page.click(".a-login__card button[type=submit]");
  await page.waitFor("!!document.querySelector('.a-nav')", { label: "dashboard" });
}

describe("end to end in a real browser", { skip: browserAvailable ? false : "no Chrome, Edge or Chromium found (set BROWSER_PATH)" }, () => {
  before(async () => {
    open = await startServer((port) => ["scripts/demo.js", `--port=${port}`], () => ({}));
    closed = await startServer(() => ["server/index.js"], (port) => ({ PORT: String(port), HOST: "127.0.0.1", NODE_ENV: "development" }));
  });
  after(async () => {
    for (const s of servers) s.kill();
    await sleep(500);
    for (const dir of [open?.dataDir, closed?.dataDir]) if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("phone: a shopper buys a single pack and a bundle, pays with QRIS, and sees the order paid", { timeout: 120_000 }, async () => {
    const page = await launch({ width: 390, height: 844, mobile: true, dpr: 2 });
    try {
      await page.goto(`${open.base}/`);
      await emptyBrowserState(page);
      await page.goto(`${open.base}/`);
      await addOnHome(page, { sku: "pedas-nampol", qty: 2 });
      await page.waitFor("document.querySelector('[data-cart-count]').textContent === '2'", { label: "cart badge 2" });
      assert.match(await page.text(".toast__text"), /2 Pedas Nampol masuk keranjang/);
      await addBundle(page, { code: "trio", comp: "B" });
      await page.waitFor("document.querySelector('[data-cart-count]').textContent === '3'", { label: "cart badge 3" });

      await page.click("[data-cart-open]");
      await page.waitFor("document.querySelectorAll('.cart-line').length === 2", { label: "two lines in the drawer" });
      const drawer = await page.text(".cart__foot");
      assert.match(drawer, /Hemat bundling/, "the bundle saving is shown");
      assert.match(drawer, /Subtotal\s+Rp\s?[\d.]+/);
      await page.click(".cart__foot .btn--primary");

      await page.waitFor("location.pathname === '/checkout/' && document.querySelectorAll('.sum-line').length === 2", { label: "checkout with two lines" });
      await fillCheckout(page);
      const total = (await page.text(".summary .totals__row.is-strong")).match(/Rp\s?([\d.]+)/)[1];
      await submitAndConfirm(page);

      await page.waitFor("location.pathname === '/pesanan/'", { label: "order page" });
      assert.match(await page.eval("location.hash"), /^#t=/, "the private token is in the address after #, not in the query");
      assert.ok(!(await page.eval("location.search")).includes("t="), "no token in the query string");
      await page.waitFor("document.querySelector('[data-qr] img') && !document.querySelector('[data-qr] img').hidden && document.querySelector('[data-qr] img').naturalWidth > 0", { label: "QR image" });
      assert.match(await page.text(".pay-amount"), new RegExp(total.replace(".", "\\.")), "the amount to pay equals the checkout total");
      assert.match(await page.text(".status-badge"), /Menunggu Pembayaran/);
      assert.equal(await page.eval("JSON.parse(localStorage.getItem('kg_cart_v1') || '{\"items\":[]}').items.length"), 0, "the cart was emptied by the order");

      // Returning to the page does not pay anything: only the gateway's notification does.
      await page.eval("location.reload()");
      await page.waitFor("document.querySelector('.status-badge')?.textContent.includes('Menunggu Pembayaran')", { label: "still waiting after reload" });

      await clickText(page, "Anggap sudah dibayar");
      await page.waitFor("document.querySelector('.status-badge')?.textContent.trim() === 'Dibayar'", { label: "paid status" });
      assert.match(await page.text(".order-main"), /Pembayaran diterima/);
      assert.deepEqual(page.problems, []);
    } finally {
      await page.close();
    }
  });

  it("desktop: the cart drawer, quantities, removal and reload behave; keyboard focus survives re-rendering", { timeout: 120_000 }, async () => {
    const page = await launch({ width: 1366, height: 800 });
    try {
      await page.goto(`${open.base}/`);
      await emptyBrowserState(page);
      await page.goto(`${open.base}/`);
      await addOnHome(page, { sku: "manis-ngegas", qty: 1 });
      await page.click("[data-cart-open]");
      await page.waitFor("document.querySelectorAll('.cart-line').length === 1", { label: "one cart line" });
      assert.match(await page.text(".cart-line__unit"), /Rp\s?27\.000/);
      await page.eval("document.querySelector('.cart-line .qty__btn:last-of-type').click()");
      await page.waitFor("/Rp\\s?54\\.000/.test(document.querySelector('.cart__foot')?.innerText || '')", { label: "subtotal updated to 2 packs" });

      await page.eval("document.querySelector('.cart-line .qty__btn:last-of-type').focus()");
      await page.eval("document.querySelector('.cart-line .qty__btn:last-of-type').click()");
      await page.waitFor("/Rp\\s?81\\.000/.test(document.querySelector('.cart__foot')?.innerText || '')", { label: "subtotal for 3 packs" });
      assert.equal(await page.eval("document.activeElement.classList.contains('qty__btn')"), true, "focus stays on the + button after the cart re-renders");

      await page.eval("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");
      await page.waitFor("document.querySelector('[data-cart-root]').dataset.open === 'false'", { label: "drawer closed by Escape" });
      await page.eval("location.reload()");
      await page.waitFor("document.querySelector('[data-cart-count]').textContent === '3'", { label: "cart survives a reload" });

      await page.goto(`${open.base}/checkout/`);
      await page.waitFor("document.querySelectorAll('.sum-line').length === 1", { label: "checkout shows the saved cart" });
      await page.eval("document.querySelector('.sum-line .qty__btn:last-of-type').focus(); document.querySelector('.sum-line .qty__btn:last-of-type').click()");
      await page.waitFor("/Rp\\s?108\\.000/.test(document.querySelector('.summary')?.innerText || '')", { label: "checkout total for 4 packs" });
      assert.equal(await page.eval("document.activeElement.classList.contains('qty__btn')"), true, "focus stays on the quantity button on the checkout page too");
      await page.click(".sum-line .link-btn");
      await page.waitFor("/Keranjangmu masih kosong/.test(document.body.innerText)", { label: "empty state after removing the last item" });
      assert.deepEqual(page.problems, []);
    } finally {
      await page.close();
    }
  });

  it("checkout checks the form: errors appear, focus goes to the first problem, and no order is created", { timeout: 90_000 }, async () => {
    const page = await launch({ width: 1366, height: 900 });
    const before = countOrders(open.dataDir);
    try {
      await page.goto(`${open.base}/`);
      await emptyBrowserState(page);
      await page.goto(`${open.base}/`);
      await addOnHome(page, { sku: "pedas-nampol" });
      await page.goto(`${open.base}/checkout/`);
      await page.waitFor("!!document.querySelector('#f-name')");
      await page.click(".co button[type=submit]");
      await page.waitFor("!!document.querySelector('.pay-bar .alert--error')", { label: "error summary" });
      assert.match(await page.text(".pay-bar .alert--error"), /Mohon periksa kembali isian berikut/);
      assert.equal(await page.eval("document.querySelector('#f-name').getAttribute('aria-invalid')"), "true");
      await page.waitFor("document.activeElement?.id === 'f-name'", { label: "focus on the first invalid field" });
      await page.fill("#f-name", "Budi Santoso");
      await page.fill("#f-phone", "123");
      await page.eval("document.querySelector('#f-phone').dispatchEvent(new Event('blur'))");
      assert.match(await page.text("#f-phone-error"), /Nomor WhatsApp tidak valid/);
      await page.fill("#f-phone", "+62 812-3456-7890");
      await page.eval("document.querySelector('#f-phone').dispatchEvent(new Event('blur'))");
      assert.equal(await page.text("#f-phone-error"), "");
      await page.fill("#f-email", "bukan-email");
      await page.eval("document.querySelector('#f-email').dispatchEvent(new Event('blur'))");
      assert.match(await page.text("#f-email-error"), /Format e-mail tidak valid/);
      await page.fill("#f-postalCode", "6028");
      await page.eval("document.querySelector('#f-postalCode').dispatchEvent(new Event('blur'))");
      assert.match(await page.text("#f-postalCode-error"), /5 angka/);
      assert.equal(countOrders(open.dataDir), before, "nothing was sent");
      assert.deepEqual(page.problems, []);
    } finally {
      await page.close();
    }
  });

  it("a double click on the confirmation button creates exactly one order", { timeout: 120_000 }, async () => {
    const page = await launch({ width: 1366, height: 900 });
    const before = countOrders(open.dataDir);
    try {
      await page.goto(`${open.base}/`);
      await emptyBrowserState(page);
      await page.goto(`${open.base}/`);
      await addOnHome(page, { sku: "pedas-nampol", qty: 2 });
      await page.goto(`${open.base}/checkout/`);
      await fillCheckout(page);
      await page.click(".co button[type=submit]");
      await page.waitFor("!!document.querySelector('.modal .btn--primary')");
      await page.eval("(() => { const b = document.querySelector('.modal .btn--primary'); b.click(); b.click(); b.click(); })()");
      await page.waitFor("location.pathname === '/pesanan/'", { label: "order page" });
      await sleep(600);
      assert.equal(countOrders(open.dataDir), before + 1, "one order, not three");
    } finally {
      await page.close();
    }
  });

  it("manual transfer: the shopper uploads a proof, the owner approves it, and the shopper sees the order paid", { timeout: 150_000 }, async () => {
    const proof = path.join(os.tmpdir(), `kg-proof-${Date.now()}.png`);
    fs.writeFileSync(proof, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(600, 7)]));
    const page = await launch({ width: 1366, height: 900 });
    try {
      await page.goto(`${open.base}/`);
      await emptyBrowserState(page);
      await page.goto(`${open.base}/`);
      await addBundle(page, { code: "duo" });
      await page.goto(`${open.base}/checkout/`);
      await fillCheckout(page, { method: "manual_transfer" });
      await submitAndConfirm(page);
      await page.waitFor("location.pathname === '/pesanan/' && !!document.querySelector('#proof-file')", { label: "bank details and upload form" });
      const orderUrl = await page.eval("location.href");
      assert.match(await page.text(".pay-box"), /BCA/);
      assert.match(await page.text(".pay-box"), /0000000000/);
      await page.setFiles("#proof-file", [proof]);
      await page.waitFor("!document.querySelector('.upload .btn--primary').disabled", { label: "upload button enabled after choosing a file" });
      await page.click(".upload .btn--primary");
      await page.waitFor("/Bukti transfer sedang diperiksa/.test(document.body.innerText)", { label: "awaiting verification" });
      assert.match(await page.text(".status-badge"), /Verifikasi Pembayaran/);

      await signInAdmin(page, open.base);
      await page.goto(`${open.base}/admin/#/pesanan?status=payment_verification`);
      await page.waitFor("document.querySelectorAll('.a-table tbody tr').length >= 1", { label: "order waiting for verification" });
      await page.eval("document.querySelector('.a-table tbody a').click()");
      await page.waitFor("[...document.querySelectorAll('button')].some((b) => b.textContent === 'Lihat bukti')", { label: "proof row" });
      await clickText(page, "Lihat bukti");
      await page.waitFor("!!document.querySelector('.a-dialog img')", { label: "the proof image" });
      await clickText(page, "Setujui: tandai dibayar");
      await page.waitFor("document.querySelector('.a-main .a-badge--ok')?.textContent === 'Dibayar'", { label: "order paid in the dashboard" });

      await page.goto(orderUrl);
      await page.waitFor("document.querySelector('.status-badge')?.textContent.trim() === 'Dibayar'", { label: "customer sees paid" });
      assert.deepEqual(page.problems, []);
    } finally {
      await page.close();
      fs.rmSync(proof, { force: true });
    }
  });

  it("admin: a wrong password is refused; the owner ships an order with a tracking number the customer then sees", { timeout: 150_000 }, async () => {
    const page = await launch({ width: 1366, height: 900 });
    try {
      await page.goto(`${open.base}/admin/`);
      await page.waitFor("!!document.querySelector('#lg-user')");
      await page.fill("#lg-user", OWNER.username);
      await page.fill("#lg-pass", "Salah-passw0rd!x");
      await page.click(".a-login__card button[type=submit]");
      await page.waitFor("!!document.querySelector('.a-login__card .alert--error')", { label: "login error" });
      assert.match(await page.text(".a-login__card .alert--error"), /Nama pengguna atau kata sandi salah/);

      // a paid order to ship: buy and "pay" through the demo gateway
      await page.goto(`${open.base}/`);
      await emptyBrowserState(page);
      await page.goto(`${open.base}/`);
      await addOnHome(page, { sku: "pedas-nampol" });
      await page.goto(`${open.base}/checkout/`);
      await fillCheckout(page);
      await submitAndConfirm(page);
      await page.waitFor("location.pathname === '/pesanan/' && !!document.querySelector('.demo-box')", { label: "order page with the demo box" });
      const orderUrl = await page.eval("location.href");
      const code = await page.text(".order-code");
      await clickText(page, "Anggap sudah dibayar");
      await page.waitFor("document.querySelector('.status-badge')?.textContent.trim() === 'Dibayar'");

      await signInAdmin(page, open.base);
      await page.goto(`${open.base}/admin/#/pesanan?q=${encodeURIComponent(code.replace(/\s*Salin$/, ""))}`);
      await page.waitFor("document.querySelectorAll('.a-table tbody tr').length === 1", { label: "search finds the order" });
      await page.eval("document.querySelector('.a-table tbody a').click()");
      await page.waitFor("[...document.querySelectorAll('button')].some((b) => b.textContent === 'Mulai proses')", { label: "status buttons" });
      for (const [button, expected] of [["Mulai proses", "Diproses"], ["Siap dikirim", "Siap Dikirim"]]) {
        await clickText(page, button);
        await clickText(page, "Ya, lanjutkan");
        await page.waitFor(`[...document.querySelectorAll('.a-bar .a-badge')].some((b) => b.textContent === ${JSON.stringify(expected)})`, { label: `status ${expected}` });
      }
      await page.fill("input[aria-label='Kurir']", "JNE");
      await page.fill("input[aria-label='Nomor resi']", "CGK0012345678");
      await clickText(page, "Simpan nomor resi");
      await page.waitFor("/Nomor resi disimpan/.test(document.body.innerText)", { label: "tracking saved" });
      await clickText(page, "Tandai dikirim");
      await clickText(page, "Ya, lanjutkan");
      await page.waitFor("[...document.querySelectorAll('.a-bar .a-badge')].some((b) => b.textContent === 'Dikirim')", { label: "shipped" });

      await page.goto(orderUrl);
      await page.waitFor("/CGK0012345678/.test(document.body.innerText)", { label: "customer sees the tracking number" });
      assert.match(await page.text(".status-badge"), /Dikirim/);
      assert.deepEqual(page.problems, []);
    } finally {
      await page.close();
    }
  });

  it("no public page scrolls sideways on a 360 px phone", { timeout: 120_000 }, async () => {
    const page = await launch({ width: 360, height: 740, mobile: true, dpr: 2 });
    try {
      await page.goto(`${open.base}/`);
      await emptyBrowserState(page);
      await page.eval("localStorage.setItem('kg_cart_v1', JSON.stringify({ v: 1, items: [{ type: 'product', sku: 'pedas-nampol', qty: 2 }, { type: 'bundle', bundle: 'family', comp: 'B', qty: 1 }] })); true");
      for (const p of ["/", "/checkout/", "/pesanan/", "/faq/", "/kebijakan/privasi", "/kebijakan/syarat-ketentuan", "/kebijakan/pengiriman", "/kebijakan/pengembalian", "/halaman-tidak-ada", "/admin/"]) {
        await page.goto(`${open.base}${p}`);
        await sleep(p === "/checkout/" ? 1800 : 700);
        const widths = await page.eval("({ scroll: document.documentElement.scrollWidth, inner: innerWidth })");
        assert.ok(widths.scroll <= widths.inner, `${p} is ${widths.scroll}px wide on a ${widths.inner}px screen`);
      }
      assert.deepEqual(page.problems, []);
    } finally {
      await page.close();
    }
  });

  it("while direct ordering is closed: marketplace buttons only, no cart, no prices, and a clear notice at checkout", { timeout: 90_000 }, async () => {
    const page = await launch({ width: 1366, height: 900 });
    try {
      await page.goto(`${closed.base}/`);
      assert.equal(await page.eval("document.body.dataset.shop"), "closed");
      assert.equal(await page.eval("getComputedStyle(document.querySelector('.cart-btn')).display"), "none", "no cart button");
      assert.equal(await page.count("[data-buy-panel] .buybox"), 0);
      assert.equal(await page.eval("[...document.querySelectorAll('.btn--shopee')].some((b) => b.offsetParent !== null)"), true, "the Shopee button is visible");
      await page.waitFor("document.querySelectorAll('.bundle-card').length === 3", { label: "bundle cards without prices" });
      assert.match(await page.text("#bundling"), /Segera hadir/);
      assert.ok(!/Tambah ke Keranjang/.test(await page.text("#bundling")));
      assert.ok(!/Rp\s?\d/.test(await page.eval("document.body.innerText")), "no price anywhere");
      await page.goto(`${closed.base}/checkout/`);
      assert.match(await page.text("main"), /Pemesanan langsung belum dibuka/);
      assert.deepEqual(page.problems, []);
    } finally {
      await page.close();
    }
  });
});

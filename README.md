# Keripik Goyang: website and online shop (V4)

The brand site plus a real shop: products, the three bundles, cart, checkout, QRIS and BCA virtual account through
Midtrans, manual bank transfer with proof upload, shipping rates, discount codes, an order page for customers and an admin
dashboard for the owner. No npm dependencies: Node.js 22.13 or newer, its built-in SQLite, and plain JavaScript.

> **Read this first.** Prices, stock, bundle prices, bank account, business identity, shipping rates and policy texts are
> **empty on purpose**. The shop stays closed (visitors see the Shopee and TikTok Shop buttons) until the owner has filled
> them in and every item of the go-live checklist in the admin is ticked. Nothing is invented.

## Try it in two minutes (no keys, no money)

```bash
npm run demo
```

Opens a complete shop with **sample** data and a **fake local payment gateway** at http://127.0.0.1:3300/ (admin at
`/admin/`, sign-in details are printed by the command and kept in `scripts/demo.js`). On an order page, the "Simulasi"
buttons make the fake gateway send a signed notification to the real webhook, so the real code path runs.

## Tests

```bash
npm test          # 214 unit and integration tests against a mock Midtrans (about 25 s)
npm run test:e2e  # 8 browser tests in headless Chrome, Edge or Chromium (set BROWSER_PATH if none is found)
```

**What the tests do and do not prove.** The payment tests check the code against the Midtrans behaviour documented
publicly (charge parameters, signature check, status re-check, amounts, duplicates, expiry, refunds). They were **never run
against the real Midtrans sandbox**, because that needs the owner's merchant account. Do that before opening the shop
(see below). Not tested: Safari, Firefox, real phones, real couriers, real bank transfers.

## Going live (owner checklist)

1. **Host.** A small server (VPS or a Node-capable platform) with Node 22.13+, a domain and HTTPS. The Wix drop page
   cannot run this; it serves static files only. Put Caddy or nginx in front (forward the `Host` header and set
   `X-Forwarded-For`), keep `HOST=127.0.0.1`.
2. **Settings file.** Copy `.env.example` to `.env` on the server. Set `PUBLIC_BASE_URL`, `TRUST_PROXY=1`, and the Midtrans
   key **there**: never in chat, never in a public file, never in the admin.
3. **Admin account.** `npm run create-admin` (there is no default account).
4. **Start.** `npm start` (use systemd or Docker so it restarts; the process exits on an unexpected crash by design).
5. **Midtrans.** Create a merchant account, test with the **sandbox** key (`SB-...`, `MIDTRANS_ENV=sandbox`), set the
   payment notification URL in the Midtrans dashboard to `https://YOUR-DOMAIN/api/webhooks/midtrans`, run a QRIS and a BCA
   virtual account test, then switch to the production key and `MIDTRANS_ENV=production`. Check Midtrans's own rules for
   food sellers and which payment methods your account has enabled.
6. **Fill in the admin** (Ringkasan, then Pengaturan dan kesiapan): product prices and stock, bundle prices or
   discounts, shipping rates (typed by hand, there is no courier API), the payment methods you really have (BCA account
   and holder for manual transfer), business identity, policy texts (have them reviewed by a lawyer), then approve the
   policies. The checklist turns green and **Buka pemesanan** becomes available.
7. **Back up** `data/` regularly (`npm run backup`), including `data/uploads` (payment proofs).

## Hosting on Vercel (closed shop only, for now)

This repository deploys to Vercel as it is (`vercel.json`, `api/index.js`, `scripts/vercel-build.mjs`): one Vercel
Function serves the pages and the API, and Vercel's CDN serves `public/assets`. No environment variables are required.
**Vercel keeps no files between function instances**, and this shop keeps its data in a SQLite file, so on Vercel:

* the database is created empty in `/tmp` on every new instance, and direct ordering stays **closed** (visitors see the
  Shopee and TikTok Shop buttons) whatever is configured;
* the admin is switched off (signing in answers "Admin tidak tersedia di hosting ini"), because prices, stock and orders
  entered there would disappear;
* `PUBLIC_BASE_URL` defaults to the project's production address (`VERCEL_PROJECT_PRODUCTION_URL`). Set it in the Vercel
  project when you add your own domain. Never set `DEMO=1` there.

To take real orders, run the shop on a server with a permanent disk (Going live, above), or move the data to a hosted
database and the payment proofs to file storage (for example a Vercel Marketplace database and Vercel Blob). The second
option is a code change: the data layer uses Node's built-in synchronous SQLite today.

Vercel's free Hobby plan is for non-commercial use; a business website belongs on the Pro plan.

## Where things live

| Path | What |
| --- | --- |
| `server/` | The server: `lib/` (pricing, stock, orders, payments, auth), `routes/` (public, admin, demo), `content/` (policy and FAQ text) |
| `public/` | Pages and assets. `partials/` holds the shared header, footer and icons. `admin/` is the dashboard |
| `server/lib/seed.js` | **The bundle rules as data**: products and the approved compositions (Duo 1+1; Trio 2+1 or 1+2; Family 4+1, 3+2, 2+3, 1+4). Each must add up to its size or the server will not start |
| `scripts/demo.js` | The demo with sample data and a fake gateway |
| `api/index.js`, `vercel.json` | Hosting on Vercel (closed shop, see above) |
| `tests/` | `*.test.js` unit and integration, `e2e/` browser tests |

Prices, stock, discounts and shipping are edited in the admin (owner role). Only the *rules* for which bundle
compositions exist are in `seed.js`; new compositions appear on the next start, and the owner can switch any of them off
in the admin without touching code.

## How money stays safe

* The browser sends only product codes, bundle compositions and quantities. The server recomputes every price, saving,
  shipping fee and total, and refuses anything that does not match.
* An order becomes **Dibayar** only from a Midtrans notification whose signature checks out **and** whose status the server
  re-reads from Midtrans, or when the owner approves a manual transfer proof. Landing on a success page changes nothing.
* Stock is reserved at checkout, deducted at payment, released on cancel or expiry; the database refuses negative stock.
* Duplicate clicks and duplicate notifications are harmless (idempotency keys, unique event keys).
* Secrets are read from environment variables only; the admin is protected by hashed passwords, lockout, CSRF tokens,
  roles and an audit log. Security headers forbid inline scripts.

## Known limits and not built

* Midtrans never exercised against the live sandbox (above). Xendit and DOKU were not implemented.
* No courier API: shipping prices are the owner's own table. No automatic tracking updates.
* No e-mail or WhatsApp sending from the server: customers get confirmation on the order page; staff contact them by WhatsApp.
* Product ingredients, allergens, shelf life and certifications are **not shown** because no verified data was supplied.
* Live Shopee review sync is not built (reviews area stays honest and empty).
* Policy and privacy texts are **drafts** and show a "Draf" banner until the owner approves them. They are not legal advice.
* `node:sqlite` is still marked experimental in Node. Pin your Node version and test before upgrading.
* Lighthouse and a formal accessibility audit were not run on V4.

## Credits

The brand name, logo, mascot, packaging and product photos belong to Keripik Goyang. The fonts in `public/assets/fonts`
are Lilita One and Plus Jakarta Sans (Google Fonts), both licensed under the SIL Open Font License 1.1
(https://openfontlicense.org).

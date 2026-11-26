# V4 development notes

Started 2026-11-06 from the owner's brief "audit, redesign and e-commerce".
Base: the V3 static brand site.

## Decisions (made 2026-11-06)
- Stack: Node 24 (built-in node:sqlite, crypto.scrypt, fetch), ZERO npm dependencies at runtime. Host needs Node >= 22.13.
- Static brand pages + JSON API + plain-JS storefront + plain-JS admin SPA, one process, SQLite file in data/.
- Payment provider: Midtrans Core API (QRIS via acquirer gopay, BCA/BNI/BRI VA), webhook SHA512 signature, Status API re-check.
  Manual BCA transfer + proof upload as fallback. No e-wallet direct integrations (QRIS covers e-wallet users).
- Shipping: admin-managed rate table (province/city, base fee for N packs + fee per extra pack). Courier APIs
  (Biteship, RajaOngkir/Komerce) evaluated but NOT integrated (no credentials; pricing unverified).
- Prices, bundle prices/discounts, stock, bank account, business identity, policies: UNSET by default.
  Ordering is closed until the readiness checklist passes (admin). Never invent values.
- Demo mode (npm run demo): sample prices + local mock gateway + loud banner; refuses to run in production.
- WhatsApp CS: +6285235794884, https://wa.me/6285235794884 (user supplied).
- Money = integer IDR. Server recomputes every price; client never sends prices.

## Verified Midtrans facts (docs read 2026-11-06)
- Base: https://api.sandbox.midtrans.com | https://api.midtrans.com ; Basic auth: server key as username, empty password.
- QRIS: POST /v2/charge {payment_type:"qris", transaction_details:{order_id,gross_amount}, qris:{acquirer:"gopay"}} ->
  actions[] generate-qr-code (PNG url); NO qr_string / expiry_time documented. QRIS max 10,000,000 IDR per tx.
- BCA VA: {payment_type:"bank_transfer", bank_transfer:{bank:"bca"}} -> va_numbers[{bank,va_number}]; min 10,000; default expiry 24h.
- custom_expiry {order_time, expiry_duration, unit} works for all but cards.
- Webhook: signature_key = SHA512(order_id + status_code + gross_amount + serverKey) (hex), gross_amount exactly as sent
  (e.g. "275000.00"); paid = status_code 200 + fraud_status accept + settlement/capture; statuses: pending(201), settlement,
  expire(202), deny, cancel, refund, partial_refund. Retries: 2xx none, 500 x1, 503 x4, 400/404 x2, other x5 at 1 min. Respond < 5 s.
  Out-of-order delivery possible -> confirm with GET /v2/{order_id}/status. Cancel pending: POST /v2/{order_id}/cancel.
- order_id must be unique per merchant forever; allowed symbols - _ ~ .  => new gateway_order_id per payment attempt.
- Fees: QRIS 0.7%; BCA/other VA IDR 4,000; GoPay 2%; ShopeePay 2% (page conflicts: 1.5%); card 2.9%+2,000. Individuals can register
  (KTP; NPWP for some packages); sandbox available at first login. Food-business restrictions NOT verified.

## Milestones
1. Audit + redesign + architecture report (docx) -> send to user first.
2. Server core + tests (catalog, bundles, pricing, cart quote, stock, orders).
3. Payments (Midtrans adapter, manual+proof, webhooks, expiry job) + mock gateway + tests.
4. Admin (auth, API, SPA) + tests.
5. Storefront (shop, cart, checkout, status, WhatsApp, FAQ, policies, footer, SEO) + E2E in headless Edge.
6. Quality: Lighthouse, security review, performance.
7. Docs, handover, packaging to Downloads (new names only).

## Status log
- 2026-11-07: milestones 1 to 5 done. Server, storefront, checkout, order page and admin built; 210 unit and integration
  tests and 8 browser tests pass (against a mock Midtrans only, never the real sandbox).
- 2026-11-26: hosting on Vercel added (`api/index.js`, `vercel.json`): closed shop only, admin off, because Vercel keeps
  no files (see README). 214 tests pass.
- Still open: milestone 6 (Lighthouse, formal accessibility and security review), owner guides, real Midtrans sandbox run.

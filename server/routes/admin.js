// The admin API. Everything except /login needs a valid session; every change needs the CSRF header; owner-only
// actions check the role; every change is written to the audit log.
import fs from "node:fs";
import path from "node:path";
import * as V from "../lib/validate.js";
import { ApiError, badRequest, conflict, forbidden, notFound, unauthorized } from "../lib/errors.js";
import { tx } from "../lib/db.js";
import { cookie } from "../lib/http.js";
import * as auth from "../lib/auth.js";
import * as orders from "../lib/orders.js";
import * as stock from "../lib/stock.js";
import * as shipping from "../lib/shipping.js";
import * as discounts from "../lib/discounts.js";
import { loadCatalog } from "../lib/catalog.js";
import { getSettings, setSettings } from "../lib/settings.js";
import { computeReadiness } from "../lib/readiness.js";
import { methodStatus } from "../lib/payments/methods.js";
import { waLink } from "../lib/wa.js";

const SAFE = new Set(["GET", "HEAD"]);
const PAGE_SIZE = 25;

export function registerAdmin(router, app) {
  const { cfg, db, clock, limiter, payments } = app;
  const now = () => clock.now();
  const secure = cfg.production;
  const COOKIE = auth.sessionCookieName(cfg.production);

  /** Wraps a handler with session, CSRF and role checks. */
  const guard = (handler, { role = "staff" } = {}) => async (ctx) => {
    const session = auth.loadSession(db, ctx.cookies[COOKIE], now());
    if (!session) throw unauthorized();
    if (!SAFE.has(ctx.method)) {
      if (!auth.csrfOk(session, ctx.req.headers["x-csrf-token"])) throw forbidden("Token keamanan tidak valid. Muat ulang halaman lalu coba lagi.");
      if (ctx.hasBody && !/^application\/json\b/i.test(ctx.req.headers["content-type"] ?? "")) throw badRequest("content_type", "Content-Type harus application/json.");
    }
    auth.requireRole(session, role);
    ctx.admin = session.user;
    ctx.session = session;
    return handler(ctx);
  };
  const owner = (handler) => guard(handler, { role: "owner" });
  const log = (ctx, action, entity, id, detail) => auth.audit(db, ctx.admin, action, entity, id, detail, now());

  /* ---------------------------------------------------------------- session */
  router.post(
    "/api/admin/login",
    async (ctx) => {
      if (cfg.ephemeralStorage) {
        throw new ApiError(503, "admin_unavailable", "Admin tidak tersedia di hosting ini: data tidak tersimpan permanen di sini, jadi harga, stok, dan pesanan tidak bisa dikelola. Jalankan toko di server dengan penyimpanan permanen (lihat README).");
      }
      const body = V.obj(await ctx.json(), "body");
      const { token, csrf, user } = await auth.login(db, body.username, body.password, ctx.ip, now());
      auth.audit(db, user, "login", "session", null, null, now());
      ctx.reply({ user, csrf }, 200, { "Set-Cookie": cookie(COOKIE, token, { maxAge: auth.SESSION_ABSOLUTE_MS / 1000, secure }) });
    },
    { before: (ctx) => limiter.hit(`login:${ctx.ip}`, { max: 12, windowMs: 15 * 60_000 }) },
  );

  router.post("/api/admin/logout", guard((ctx) => {
    auth.destroySession(db, ctx.cookies[COOKIE]);
    ctx.reply({ ok: true }, 200, { "Set-Cookie": cookie(COOKIE, "", { maxAge: 0, secure }) });
  }));

  router.get("/api/admin/me", guard((ctx) => ({ user: ctx.admin, csrf: ctx.session.csrf, demo: cfg.demo, production: cfg.production })));

  router.post("/api/admin/password", guard(async (ctx) => {
    // Otherwise a hijacked session could be used to guess the current password without any limit.
    limiter.hit(`pwchange:${ctx.admin.id}`, { max: 6, windowMs: 15 * 60_000 });
    const body = V.obj(await ctx.json(), "body");
    const row = db.prepare("SELECT * FROM admin_users WHERE id = ?").get(ctx.admin.id);
    if (!(await auth.verifyPassword(String(body.current ?? ""), row.password_hash))) throw badRequest("wrong_password", "Kata sandi saat ini salah.", { field: "current" });
    await auth.setPassword(db, row.username, String(body.next ?? ""));
    log(ctx, "password_change", "admin_user", row.id);
    ctx.reply({ ok: true, relogin: true }, 200, { "Set-Cookie": cookie(COOKIE, "", { maxAge: 0, secure }) });
  }));

  /* ---------------------------------------------------------------- dashboard */
  router.get("/api/admin/summary", guard(() => {
    const settings = getSettings(db);
    const catalog = loadCatalog(db);
    const readiness = computeReadiness(db, cfg, settings, catalog);
    const counts = Object.fromEntries(db.prepare("SELECT status, COUNT(*) AS n FROM orders GROUP BY status").all().map((r) => [r.status, r.n]));
    const wibDay = Math.floor((now().getTime() + 7 * 3_600_000) / 86_400_000) * 86_400_000 - 7 * 3_600_000;
    const sum = (sinceMs) => db.prepare("SELECT COUNT(*) AS orders, COALESCE(SUM(total), 0) AS revenue FROM orders WHERE paid_at >= ? AND status NOT IN ('cancelled','refunded')").get(new Date(sinceMs).toISOString());
    return {
      counts,
      orderingOpen: readiness.orderingOpen,
      readiness: { ok: readiness.ok, failing: readiness.checks.filter((c) => c.required && !c.ok).map((c) => c.label) },
      awaitingVerification: counts.payment_verification ?? 0,
      attention: db.prepare("SELECT COUNT(*) AS n FROM orders WHERE attention IS NOT NULL").get().n,
      today: sum(wibDay),
      last7days: sum(wibDay - 6 * 86_400_000),
      lowStock: catalog.products.filter((p) => p.enabled && p.available <= 10).map((p) => ({ sku: p.sku, name: p.name, available: p.available })),
    };
  }));

  /* ---------------------------------------------------------------- orders */
  const likeEscape = (s) => s.replace(/[\\%_]/g, "\\$&");
  router.get("/api/admin/orders", guard((ctx) => {
    const q = String(ctx.query.q ?? "").trim().slice(0, 60);
    const where = [];
    const args = [];
    if (q) {
      // Phone numbers are stored as 62xxxxxxxxxx; staff type them as 0812... or +62 812... A query that looks like a phone
      // number (digits, spaces, + - . ( ) only) is also compared in the stored form. Anything else is a name or order code.
      const phoneLike = /^[+\d\s().-]{3,}$/.test(q);
      const digits = q.replace(/\D/g, "");
      const phoneForm = digits.startsWith("0") ? `62${digits.slice(1)}` : digits;
      if (phoneLike && phoneForm) {
        where.push("(o.code LIKE ? ESCAPE '\\' OR o.customer_name LIKE ? ESCAPE '\\' OR o.customer_phone LIKE ? ESCAPE '\\')");
        args.push(`%${likeEscape(q)}%`, `%${likeEscape(q)}%`, `%${likeEscape(phoneForm)}%`);
      } else {
        where.push("(o.code LIKE ? ESCAPE '\\' OR o.customer_name LIKE ? ESCAPE '\\')");
        args.push(`%${likeEscape(q)}%`, `%${likeEscape(q)}%`);
      }
    }
    if (ctx.query.status) {
      where.push("o.status = ?");
      args.push(String(ctx.query.status));
    }
    if (ctx.query.attention === "1") where.push("o.attention IS NOT NULL");
    for (const [key, op] of [["from", ">="], ["to", "<="]]) {
      if (ctx.query[key]) {
        const d = new Date(ctx.query[key]);
        if (Number.isNaN(d.getTime())) throw badRequest("invalid_field", "Tanggal tidak valid.", { field: key });
        where.push(`o.created_at ${op} ?`);
        args.push(key === "to" && /^\d{4}-\d{2}-\d{2}$/.test(ctx.query.to) ? new Date(d.getTime() + 86_400_000 - 1).toISOString() : d.toISOString());
      }
    }
    const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const page = Math.max(1, Number(ctx.query.page) || 1);
    const total = db.prepare(`SELECT COUNT(*) AS n FROM orders o ${clause}`).get(...args).n;
    const rows = db
      .prepare(`SELECT o.id, o.code, o.status, o.attention, o.customer_name, o.customer_phone, o.total, o.payment_method, o.created_at, o.paid_at,
          (SELECT group_concat(qty || 'x ' || label || CASE WHEN detail IS NOT NULL AND line_type = 'bundle' THEN ' (' || detail || ')' ELSE '' END, '; ') FROM order_items WHERE order_id = o.id) AS items
        FROM orders o ${clause} ORDER BY o.id DESC LIMIT ? OFFSET ?`)
      .all(...args, PAGE_SIZE, (page - 1) * PAGE_SIZE)
      .map((r) => ({ ...r, status_label: orders.STATUS_LABEL[r.status] }));
    return { rows, total, page, pageSize: PAGE_SIZE };
  }));

  const orderDetail = (id) => {
    const order = orders.getById(db, id);
    if (!order) throw notFound("Pesanan tidak ditemukan.");
    const { public_token, ...safe } = order;
    const settings = getSettings(db);
    return {
      order: { ...safe, status_label: orders.STATUS_LABEL[order.status], next: orders.NEXT[order.status] },
      items: orders.itemsOf(db, id).map((i) => ({ ...i, packs: JSON.parse(i.packs_json) })),
      events: db.prepare("SELECT at, type, from_status, to_status, actor, note FROM order_events WHERE order_id = ? ORDER BY id").all(id),
      payments: db.prepare("SELECT id, provider, method, gateway_order_id, amount, status, va_bank, va_number, expires_at, last_checked_at, error, created_at, paid_at FROM payments WHERE order_id = ? ORDER BY id").all(id),
      proofs: db.prepare("SELECT id, payment_id, mime, size, uploaded_at, verdict, verdict_at, note FROM payment_proofs WHERE order_id = ? ORDER BY id").all(id),
      customerWhatsApp: order.customer_phone ? waLink(order.customer_phone, `Halo ${order.customer_name ?? ""}, kami dari ${settings.store_name} mengenai pesanan ${order.code}.`) : null,
    };
  };
  router.get("/api/admin/orders/:id", guard((ctx) => orderDetail(Number(ctx.params.id))));

  router.post("/api/admin/orders/:id/status", guard(async (ctx) => {
    const id = Number(ctx.params.id);
    const body = V.obj(await ctx.json(), "body");
    const to = V.oneOf(body.to, "to", Object.keys(orders.NEXT));
    const note = V.str(body.note, "note", { max: 300, optional: true });
    const order = orders.getById(db, id);
    if (!order) throw notFound("Pesanan tidak ditemukan.");
    if (to === "paid") throw conflict("use_payment_flow", "Pesanan ditandai lunas hanya lewat notifikasi pembayaran yang terverifikasi, atau dengan menyetujui bukti transfer manual.");
    if (to === "refunded") auth.requireRole(ctx.session, "owner");
    if (to === "cancelled" && ["paid", "processing", "ready_to_ship"].includes(order.status)) auth.requireRole(ctx.session, "owner");
    if (to === "cancelled" && ["pending_payment", "payment_verification"].includes(order.status)) {
      await payments.cancelOpenPayments(order, "Dibatalkan admin");
    }
    const restock = typeof body.restock === "boolean" ? body.restock : undefined;
    tx(db, () => orders.transition(db, id, to, { actor: ctx.admin.username, now: now(), note, reason: note ?? "Dibatalkan admin", restock, adminId: ctx.admin.id }));
    log(ctx, "order_status", "order", id, { from: order.status, to, restock });
    return orderDetail(id);
  }));

  router.post("/api/admin/orders/:id/tracking", guard(async (ctx) => {
    const id = Number(ctx.params.id);
    const body = V.obj(await ctx.json(), "body");
    const courier = V.str(body.courier, "courier", { max: 40, label: "Kurir" });
    const number = V.str(body.number, "number", { max: 60, pattern: /^[A-Za-z0-9\-_/.]+$/, label: "Nomor resi" });
    if (!orders.getById(db, id)) throw notFound("Pesanan tidak ditemukan.");
    tx(db, () => {
      db.prepare("UPDATE orders SET tracking_courier = ?, tracking_number = ?, updated_at = ? WHERE id = ?").run(courier, number, now().toISOString(), id);
      orders.addEvent(db, id, "tracking", { actor: ctx.admin.username, note: `${courier} ${number}` }, now().toISOString());
    });
    log(ctx, "order_tracking", "order", id, { courier });
    return orderDetail(id);
  }));

  router.post("/api/admin/orders/:id/note", guard(async (ctx) => {
    const id = Number(ctx.params.id);
    const body = V.obj(await ctx.json(), "body");
    if (!orders.getById(db, id)) throw notFound("Pesanan tidak ditemukan.");
    db.prepare("UPDATE orders SET admin_note = ?, updated_at = ? WHERE id = ?").run(V.str(body.note, "note", { max: 1000, optional: true }), now().toISOString(), id);
    return orderDetail(id);
  }));

  router.post("/api/admin/orders/:id/attention/clear", guard(async (ctx) => {
    const id = Number(ctx.params.id);
    const body = V.obj(await ctx.json(), "body");
    const note = V.str(body.note, "note", { max: 300, label: "Catatan penanganan" });
    if (!orders.getById(db, id)) throw notFound("Pesanan tidak ditemukan.");
    tx(db, () => {
      db.prepare("UPDATE orders SET attention = NULL, updated_at = ? WHERE id = ?").run(now().toISOString(), id);
      orders.addEvent(db, id, "attention_cleared", { actor: ctx.admin.username, note }, now().toISOString());
    });
    log(ctx, "attention_clear", "order", id, { note });
    return orderDetail(id);
  }));

  router.post("/api/admin/orders/:id/recheck", guard(async (ctx) => {
    const id = Number(ctx.params.id);
    const open = payments.activePaymentOf(id);
    if (open) await payments.refresh(open.id);
    return orderDetail(id);
  }));

  router.post("/api/admin/orders/:id/anonymize", owner(async (ctx) => {
    const id = Number(ctx.params.id);
    const order = orders.getById(db, id);
    if (!order) throw notFound("Pesanan tidak ditemukan.");
    if (!["delivered", "cancelled", "refunded"].includes(order.status)) throw conflict("not_final", "Data pribadi hanya dapat dihapus setelah pesanan selesai, dibatalkan, atau dikembalikan.");
    const proofs = db.prepare("SELECT file FROM payment_proofs WHERE order_id = ?").all(id);
    tx(db, () => {
      db.prepare(
        "UPDATE orders SET customer_name = '[dihapus]', customer_phone = NULL, customer_email = NULL, address_line = '[dihapus]', district = NULL, village = NULL, postal_code = NULL, delivery_notes = NULL, admin_note = NULL, anonymized_at = ?, updated_at = ? WHERE id = ?",
      ).run(now().toISOString(), now().toISOString(), id);
      db.prepare("DELETE FROM payment_proofs WHERE order_id = ?").run(id);
      orders.addEvent(db, id, "anonymized", { actor: ctx.admin.username, note: "Data pribadi pelanggan dihapus (UU PDP)" }, now().toISOString());
    });
    for (const p of proofs) fs.rmSync(path.join(cfg.dataDir, "uploads", "proofs", p.file), { force: true });
    log(ctx, "order_anonymize", "order", id);
    return orderDetail(id);
  }));

  router.get("/api/admin/proofs/:id/file", guard((ctx) => {
    const proof = db.prepare("SELECT * FROM payment_proofs WHERE id = ?").get(Number(ctx.params.id));
    if (!proof) throw notFound("Bukti pembayaran tidak ditemukan.");
    const file = path.join(cfg.dataDir, "uploads", "proofs", path.basename(proof.file));
    if (!fs.existsSync(file)) throw notFound("Berkas bukti pembayaran tidak ditemukan.");
    ctx.sendBuffer(200, fs.readFileSync(file), proof.mime, { "Content-Disposition": "inline", "Content-Security-Policy": "sandbox; default-src 'none'" });
  }));

  router.post("/api/admin/proofs/:id/review", guard(async (ctx) => {
    const body = V.obj(await ctx.json(), "body");
    const verdict = V.oneOf(body.verdict, "verdict", ["approved", "rejected"]);
    const note = V.str(body.note, "note", { max: 300, optional: true });
    const proofId = Number(ctx.params.id);
    const result = payments.reviewProof(proofId, verdict, ctx.admin, note);
    const proof = db.prepare("SELECT order_id FROM payment_proofs WHERE id = ?").get(proofId);
    log(ctx, `proof_${verdict}`, "payment_proof", proofId, { orderId: proof.order_id, outcome: result.outcome });
    return orderDetail(proof.order_id);
  }));

  /* ---------------------------------------------------------------- catalogue */
  const adminCatalog = () => {
    const c = loadCatalog(db);
    return {
      products: c.products,
      bundles: c.bundles.map((b) => ({ ...b, compositions: b.compositions })),
      movements: db.prepare("SELECT * FROM stock_movements ORDER BY id DESC LIMIT 40").all(),
    };
  };
  router.get("/api/admin/catalog", guard(adminCatalog));

  router.put("/api/admin/products/:sku", owner(async (ctx) => {
    const sku = ctx.params.sku;
    const body = V.obj(await ctx.json(), "body");
    const p = db.prepare("SELECT * FROM products WHERE sku = ?").get(sku);
    if (!p) throw notFound("Produk tidak ditemukan.");
    const price = "price" in body ? V.int(body.price, "price", { min: 1000, max: 10_000_000, optional: true, label: "Harga" }) : p.price;
    const enabled = "enabled" in body ? (V.bool(body.enabled, "enabled") ? 1 : 0) : p.enabled;
    const max = "maxPerOrder" in body ? V.int(body.maxPerOrder, "maxPerOrder", { min: 1, max: 200 }) : p.max_per_order;
    db.prepare("UPDATE products SET price = ?, enabled = ?, max_per_order = ? WHERE sku = ?").run(price, enabled, max, sku);
    log(ctx, "product_update", "product", sku, { price, enabled, maxPerOrder: max });
    return adminCatalog();
  }));

  router.post("/api/admin/products/:sku/stock", owner(async (ctx) => {
    const body = V.obj(await ctx.json(), "body");
    const onHand = V.int(body.onHand, "onHand", { min: 0, max: 1_000_000, label: "Stok" });
    const note = V.str(body.note, "note", { max: 200, optional: true });
    const result = tx(db, () => stock.setOnHand(db, ctx.params.sku, onHand, ctx.admin.id, note, now().toISOString()));
    log(ctx, "stock_set", "product", ctx.params.sku, { ...result, note });
    return adminCatalog();
  }));

  router.put("/api/admin/bundles/:code", owner(async (ctx) => {
    const code = ctx.params.code;
    const body = V.obj(await ctx.json(), "body");
    const b = db.prepare("SELECT * FROM bundles WHERE code = ?").get(code);
    if (!b) throw notFound("Bundling tidak ditemukan.");
    const price = "price" in body ? V.int(body.price, "price", { min: 1000, max: 100_000_000, optional: true, label: "Harga bundling" }) : b.price;
    let type = b.discount_type;
    let value = b.discount_value;
    if ("discountType" in body) {
      type = V.oneOf(body.discountType, "discountType", ["percent", "amount"], { optional: true });
      value = type ? V.int(body.discountValue, "discountValue", { min: 1, max: type === "percent" ? 90 : 100_000_000, label: "Nilai diskon" }) : null;
    }
    const enabled = "enabled" in body ? (V.bool(body.enabled, "enabled") ? 1 : 0) : b.enabled;
    db.prepare("UPDATE bundles SET price = ?, discount_type = ?, discount_value = ?, enabled = ? WHERE code = ?").run(price, type, value, enabled, code);
    log(ctx, "bundle_update", "bundle", code, { price, type, value, enabled });
    return adminCatalog();
  }));

  router.put("/api/admin/bundles/:code/compositions/:id", owner(async (ctx) => {
    const body = V.obj(await ctx.json(), "body");
    const enabled = V.bool(body.enabled, "enabled") ? 1 : 0;
    const res = db.prepare("UPDATE bundle_compositions SET enabled = ? WHERE bundle_code = ? AND comp_id = ?").run(enabled, ctx.params.code, ctx.params.id);
    if (res.changes === 0) throw notFound("Komposisi tidak ditemukan.");
    log(ctx, "composition_update", "bundle", `${ctx.params.code}/${ctx.params.id}`, { enabled });
    return adminCatalog();
  }));

  /* ---------------------------------------------------------------- shipping and discounts */
  router.get("/api/admin/shipping-rates", guard(() => ({ rates: shipping.listRates(db) })));
  const rateColumns = ["courier", "service", "province", "city", "base_fee", "base_packs", "extra_fee", "eta_min_days", "eta_max_days", "enabled"];
  router.post("/api/admin/shipping-rates", owner(async (ctx) => {
    const r = shipping.validateRate(await ctx.json());
    const res = db.prepare(`INSERT INTO shipping_rates (${rateColumns.join(", ")}) VALUES (${rateColumns.map(() => "?").join(", ")})`).run(...rateColumns.map((c) => r[c]));
    log(ctx, "rate_create", "shipping_rate", res.lastInsertRowid, r);
    return { rates: shipping.listRates(db) };
  }));
  router.put("/api/admin/shipping-rates/:id", owner(async (ctx) => {
    const r = shipping.validateRate(await ctx.json());
    const res = db.prepare(`UPDATE shipping_rates SET ${rateColumns.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`).run(...rateColumns.map((c) => r[c]), Number(ctx.params.id));
    if (res.changes === 0) throw notFound("Tarif tidak ditemukan.");
    log(ctx, "rate_update", "shipping_rate", ctx.params.id, r);
    return { rates: shipping.listRates(db) };
  }));
  router.delete("/api/admin/shipping-rates/:id", owner((ctx) => {
    db.prepare("DELETE FROM shipping_rates WHERE id = ?").run(Number(ctx.params.id));
    log(ctx, "rate_delete", "shipping_rate", ctx.params.id);
    return { rates: shipping.listRates(db) };
  }));

  const codeColumns = ["code", "type", "value", "max_discount", "min_subtotal", "max_uses", "starts_at", "ends_at", "enabled", "description"];
  router.get("/api/admin/discounts", guard(() => ({ codes: db.prepare("SELECT * FROM discount_codes ORDER BY code").all() })));
  router.post("/api/admin/discounts", owner(async (ctx) => {
    const c = discounts.validateCodeInput(await ctx.json());
    if (db.prepare("SELECT 1 FROM discount_codes WHERE code = ?").get(c.code)) throw conflict("duplicate", "Kode ini sudah ada.");
    db.prepare(`INSERT INTO discount_codes (${codeColumns.join(", ")}) VALUES (${codeColumns.map(() => "?").join(", ")})`).run(...codeColumns.map((k) => c[k]));
    log(ctx, "discount_create", "discount", c.code, c);
    return { codes: db.prepare("SELECT * FROM discount_codes ORDER BY code").all() };
  }));
  router.put("/api/admin/discounts/:code", owner(async (ctx) => {
    const c = discounts.validateCodeInput({ ...(await ctx.json()), code: ctx.params.code });
    const res = db.prepare(`UPDATE discount_codes SET ${codeColumns.filter((k) => k !== "code").map((k) => `${k} = ?`).join(", ")} WHERE code = ?`).run(...codeColumns.filter((k) => k !== "code").map((k) => c[k]), c.code);
    if (res.changes === 0) throw notFound("Kode tidak ditemukan.");
    log(ctx, "discount_update", "discount", c.code, c);
    return { codes: db.prepare("SELECT * FROM discount_codes ORDER BY code").all() };
  }));
  router.delete("/api/admin/discounts/:code", owner((ctx) => {
    db.prepare("DELETE FROM discount_codes WHERE code = ?").run(String(ctx.params.code).toUpperCase());
    log(ctx, "discount_delete", "discount", ctx.params.code);
    return { codes: db.prepare("SELECT * FROM discount_codes ORDER BY code").all() };
  }));

  /* ---------------------------------------------------------------- settings and readiness */
  const settingsPayload = () => {
    const settings = getSettings(db);
    const catalog = loadCatalog(db);
    return { settings, readiness: computeReadiness(db, cfg, settings, catalog), methods: methodStatus(cfg, settings), gatewayConfigured: Boolean(cfg.midtrans.serverKey), gatewayEnvironment: cfg.midtrans.environment, demo: cfg.demo };
  };
  router.get("/api/admin/settings", guard(settingsPayload));
  router.get("/api/admin/readiness", guard(() => settingsPayload().readiness));
  router.put("/api/admin/settings", owner(async (ctx) => {
    const patch = V.obj(await ctx.json(), "body");
    const result = tx(db, () => {
      const r = setSettings(db, patch, now());
      // The checklist gates the moment the owner asks to OPEN ordering. Other edits are always saved: if one of them
      // (or the stock running out) makes the shop not ready, it simply stays closed until the list is complete again.
      if (patch.ordering_enabled === true) {
        const readiness = computeReadiness(db, cfg, r.settings, loadCatalog(db));
        if (!readiness.ok) {
          throw new ApiError(409, "not_ready", "Pemesanan belum bisa dibuka. Lengkapi dulu daftar periksa kesiapan.", { failing: readiness.checks.filter((c) => c.required && !c.ok).map((c) => ({ id: c.id, label: c.label, detail: c.detail })) });
        }
      }
      return r;
    });
    log(ctx, "settings_update", "settings", null, { keys: result.changed });
    return settingsPayload();
  }));

  /* ---------------------------------------------------------------- users and audit */
  router.get("/api/admin/users", owner(() => ({ users: db.prepare("SELECT id, username, role, created_at, last_login_at, disabled FROM admin_users ORDER BY id").all() })));
  router.post("/api/admin/users", owner(async (ctx) => {
    const body = V.obj(await ctx.json(), "body");
    const name = await auth.createAdmin(db, { username: body.username, password: body.password, role: body.role ?? "staff" }, now());
    log(ctx, "user_create", "admin_user", name, { role: body.role ?? "staff" });
    return { users: db.prepare("SELECT id, username, role, created_at, last_login_at, disabled FROM admin_users ORDER BY id").all() };
  }));
  router.post("/api/admin/users/:id/disable", owner(async (ctx) => {
    const id = Number(ctx.params.id);
    const body = V.obj(await ctx.json(), "body");
    if (id === ctx.admin.id) throw conflict("self", "Anda tidak dapat menonaktifkan akun Anda sendiri.");
    const disabled = V.bool(body.disabled, "disabled") ? 1 : 0;
    db.prepare("UPDATE admin_users SET disabled = ? WHERE id = ?").run(disabled, id);
    if (disabled) db.prepare("DELETE FROM admin_sessions WHERE user_id = ?").run(id);
    log(ctx, disabled ? "user_disable" : "user_enable", "admin_user", id);
    return { users: db.prepare("SELECT id, username, role, created_at, last_login_at, disabled FROM admin_users ORDER BY id").all() };
  }));
  router.get("/api/admin/audit", owner(() => ({ rows: db.prepare("SELECT * FROM audit_log ORDER BY id DESC LIMIT 200").all() })));
}

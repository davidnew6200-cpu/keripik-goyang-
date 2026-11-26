/* ==========================================================================
   KERIPIK GOYANG: admin dashboard. Plain JavaScript, no dependencies, no frameworks.

   Everything shown here comes from /api/admin/*, which checks the session, the CSRF token and the role on every call.
   All text from the server (customer names, addresses, notes) is put on the page as TEXT, never as HTML.
   Money, stock and order status are decided by the server; this file only asks for changes and shows the answer.
   ========================================================================== */
(function () {
  "use strict";

  const doc = document;
  const rootEl = doc.getElementById("adm-root");
  const SVG_NS = "http://www.w3.org/2000/svg";
  const S = { me: null, csrf: null, filters: {}, settings: null };

  /* ---------------------------------------------------------------- helpers */
  const $ = (selector, scope) => (scope || doc).querySelector(selector);
  const $$ = (selector, scope) => Array.from((scope || doc).querySelectorAll(selector));

  function h(tag, props, ...kids) {
    const node = doc.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value === null || value === undefined || value === false) continue;
      if (key === "class") node.className = value;
      else if (key === "text") node.textContent = value;
      else if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value === true ? "" : String(value));
    }
    const add = (kid) => {
      if (kid === null || kid === undefined || kid === false) return;
      if (Array.isArray(kid)) kid.forEach(add);
      else node.append(kid instanceof Node ? kid : doc.createTextNode(String(kid)));
    };
    kids.forEach(add);
    return node;
  }

  function icon(name, extra) {
    const svg = doc.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", `icon${extra ? ` ${extra}` : ""}`);
    svg.setAttribute("aria-hidden", "true");
    const use = doc.createElementNS(SVG_NS, "use");
    use.setAttribute("href", `#i-${name}`);
    svg.appendChild(use);
    return svg;
  }

  const rupiah = (n) => (n === null || n === undefined ? "-" : `Rp ${Math.round(n).toLocaleString("id-ID")}`);
  const fmtDate = (iso) => (iso ? new Date(iso).toLocaleString("id-ID", { timeZone: "Asia/Jakarta", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "-");

  const STATUS = {
    pending_payment: ["Menunggu Pembayaran", "wait"], payment_verification: ["Verifikasi Pembayaran", "wait"], paid: ["Dibayar", "ok"], processing: ["Diproses", "ok"],
    ready_to_ship: ["Siap Dikirim", "ok"], shipped: ["Dikirim", "ok"], delivered: ["Selesai", "ok"], cancelled: ["Dibatalkan", "bad"], refunded: ["Dikembalikan", "bad"],
  };
  const METHOD = { qris: "QRIS", bca_va: "BCA VA", bni_va: "BNI VA", bri_va: "BRI VA", manual_transfer: "Transfer manual" };
  const ATTENTION = {
    amount_mismatch: "Nominal pembayaran tidak sama", late_payment_no_stock: "Bayar terlambat, stok habis (perlu refund)", duplicate_payment: "Pembayaran ganda (perlu refund)",
    partial_refund: "Refund sebagian di gateway", chargeback: "Chargeback di gateway",
  };
  const PAYMENT_STATUS = { pending: "Menunggu", awaiting_verification: "Menunggu verifikasi", paid: "Dibayar", failed: "Gagal", expired: "Kedaluwarsa", cancelled: "Dibatalkan", refunded: "Dikembalikan" };

  const badge = (status) => h("span", { class: `a-badge a-badge--${STATUS[status]?.[1] ?? "wait"}`, text: STATUS[status]?.[0] ?? status });

  class SessionEnded extends Error {}

  async function api(path, { method = "GET", body, raw = false, quiet401 = false } = {}) {
    const headers = {};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (!["GET", "HEAD"].includes(method) && S.csrf) headers["X-CSRF-Token"] = S.csrf;
    let response;
    try {
      response = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: "same-origin" });
    } catch {
      throw new Error("Tidak dapat terhubung ke server. Periksa koneksi lalu coba lagi.");
    }
    if (raw && response.ok) return response;
    let data = null;
    try {
      data = await response.json();
    } catch {
      /* not JSON */
    }
    if (response.status === 401 && !path.endsWith("/login") && !quiet401) {
      S.me = null;
      showLogin("Sesi berakhir. Silakan masuk lagi.");
      throw new SessionEnded("Sesi berakhir");
    }
    if (!response.ok) {
      const error = new Error(data?.error?.message || "Terjadi kesalahan.");
      error.status = response.status;
      error.code = data?.error?.code;
      error.details = data?.error?.details;
      throw error;
    }
    return data;
  }

  function toast(message, kind = "ok") {
    let host = $(".a-toasts");
    if (!host) {
      host = h("div", { class: "a-toasts", role: "status", "aria-live": "polite" });
      doc.body.append(host);
    }
    const node = h("div", { class: `a-toast a-toast--${kind}`, text: message });
    host.append(node);
    setTimeout(() => node.remove(), kind === "bad" ? 9000 : 4000);
  }

  const fail = (error) => {
    if (error instanceof SessionEnded) return;
    toast(error.message || "Terjadi kesalahan.", "bad");
  };

  /** A modal dialog. actions: [{ label, kind, run: async (close) => {} }]. Resolves nothing; the actions do the work. */
  function dialog({ title, body, actions }) {
    const previous = doc.activeElement;
    const close = () => {
      node.remove();
      doc.removeEventListener("keydown", onKey);
      previous?.focus?.();
    };
    const onKey = (event) => {
      if (event.key === "Escape") close();
      if (event.key === "Tab") {
        const focusable = $$("button, input, select, textarea, a[href]", node).filter((e) => !e.disabled);
        if (!focusable.length) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (event.shiftKey && doc.activeElement === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && doc.activeElement === last) { event.preventDefault(); first.focus(); }
      }
    };
    const message = h("div", { "aria-live": "assertive" });
    const buttons = actions.map((a) => {
      const button = h("button", { class: `btn btn--sm ${a.kind === "primary" ? "btn--primary" : a.kind === "danger" ? "btn--shopee" : "btn--ghost-dark"}`, type: "button", text: a.label });
      button.addEventListener("click", async () => {
        buttons.forEach((b) => (b.disabled = true));
        message.replaceChildren();
        try {
          await a.run(close);
        } catch (error) {
          if (!(error instanceof SessionEnded)) message.append(h("div", { class: "alert alert--error", role: "alert" }, icon("alert"), h("p", { text: error.message })));
        } finally {
          buttons.forEach((b) => (b.disabled = false));
        }
      });
      return button;
    });
    const node = h("div", { class: "a-dialog", role: "dialog", "aria-modal": "true", "aria-labelledby": "dlg-t" },
      h("div", { class: "a-dialog__panel" }, h("h2", { id: "dlg-t", text: title }), body, message, h("div", { class: "a-actions" }, buttons)));
    doc.addEventListener("keydown", onKey);
    doc.body.append(node);
    $("input, textarea, select, button", node)?.focus();
    return { close };
  }

  /** Simple confirmation. */
  const confirmBox = (title, text, label, kind = "primary") =>
    new Promise((resolve) => {
      const { close } = dialog({ title, body: h("p", { text }), actions: [
        { label: "Batal", run: async (c) => { c(); resolve(false); } },
        { label, kind, run: async (c) => { c(); resolve(true); } },
      ] });
      void close;
    });

  let uid = 0;
  /** A labelled form field; the label is tied to the control with for/id so screen readers announce it. */
  const field = (label, control, hint, full) => {
    if (!control.id) control.id = `af-${++uid}`;
    return h("div", { class: `field${full ? " field--full" : ""}` }, h("label", { class: "field__label", for: control.id }, label), control, hint ? h("p", { class: "field__hint", text: hint }) : null);
  };
  const input = (props) => h("input", { class: "field__input", ...props });
  const checkbox = (props) => h("input", { type: "checkbox", ...props });
  const select = (options, value, props) => {
    const el = h("select", { class: "field__input", ...props }, options.map(([v, l]) => h("option", { value: v, text: l })));
    el.value = value ?? "";
    return el;
  };
  const textarea = (props) => h("textarea", { class: "field__input", rows: 3, ...props });
  const numOrNull = (el) => (el.value.trim() === "" ? null : Number(el.value));
  const strOrNull = (el) => (el.value.trim() === "" ? null : el.value.trim());

  function table(columns, rows, { empty = "Belum ada data." } = {}) {
    if (!rows.length) return h("div", { class: "a-box a-empty", text: empty });
    return h("div", { class: "a-table-wrap" }, h("table", { class: "a-table" },
      h("thead", {}, h("tr", {}, columns.map((c) => h("th", { class: c.num ? "num" : "", scope: "col", text: c.head })))),
      h("tbody", {}, rows.map((row) => h("tr", {}, columns.map((c) => h("td", { class: c.num ? "num" : "" }, c.cell(row))))))));
  }

  /* ---------------------------------------------------------------- sign in */
  function showLogin(notice) {
    S.me = null;
    S.csrf = null;
    const user = input({ id: "lg-user", name: "username", autocomplete: "username", required: true });
    const pass = input({ id: "lg-pass", name: "password", type: "password", autocomplete: "current-password", required: true });
    const message = h("div", { "aria-live": "assertive" });
    if (notice) message.append(h("div", { class: "alert alert--warn", role: "alert" }, icon("alert"), h("p", { text: notice })));
    const submit = h("button", { class: "btn btn--primary btn--block", type: "submit", text: "Masuk" });
    const form = h("form", { class: "a-login__card", novalidate: "", onsubmit: async (event) => {
      event.preventDefault();
      message.replaceChildren();
      if (!user.value.trim() || !pass.value) return void message.append(h("div", { class: "alert alert--error", role: "alert" }, icon("alert"), h("p", { text: "Isi nama pengguna dan kata sandi." })));
      submit.disabled = true;
      submit.textContent = "Memeriksa...";
      try {
        const result = await api("/api/admin/login", { method: "POST", body: { username: user.value.trim(), password: pass.value } });
        S.me = result.user;
        S.csrf = result.csrf;
        pass.value = "";
        await start();
      } catch (error) {
        submit.disabled = false;
        submit.textContent = "Masuk";
        message.replaceChildren(h("div", { class: "alert alert--error", role: "alert" }, icon("alert"), h("p", { text: error.message })));
      }
    } },
      h("img", { class: "a-login__logo", src: "/assets/img/logo.webp", alt: "Keripik Goyang", width: "640", height: "356" }),
      h("h1", { text: "Admin" }),
      h("p", { class: "a-muted", text: "Masuk untuk mengelola pesanan, stok, dan pengaturan toko." }),
      h("div", { style: "height:1rem" }),
      h("div", { class: "field" }, h("label", { class: "field__label", for: "lg-user", text: "Nama pengguna" }), user),
      h("div", { class: "field" }, h("label", { class: "field__label", for: "lg-pass", text: "Kata sandi" }), pass),
      message,
      h("div", { style: "height:1rem" }),
      submit,
    );
    rootEl.replaceChildren(h("main", { class: "a-login", id: "adm-main" }, form));
    user.focus();
  }

  /* ---------------------------------------------------------------- shell and routing */
  const NAV = [
    ["#/ringkasan", "Ringkasan", "package", false],
    ["#/pesanan", "Pesanan", "cart", false],
    ["#/katalog", "Produk, bundling, dan stok", "package", false],
    ["#/pengiriman", "Tarif pengiriman", "truck", false],
    ["#/promo", "Kode diskon", "star", false],
    ["#/pengaturan", "Pengaturan dan kesiapan", "info", false],
    ["#/pengguna", "Pengguna", "user", true],
    ["#/log", "Log aktivitas", "clock", true],
  ];

  function shell(route, content) {
    const nav = h("nav", { class: "a-nav", "data-open": "false", "aria-label": "Menu admin" },
      NAV.filter(([, , , ownerOnly]) => !ownerOnly || S.me.role === "owner").map(([href, label]) => h("a", { href, "aria-current": href === `#/${route}` ? "page" : null, text: label })),
      h("small", { text: "Toko" }),
      h("a", { href: "/", target: "_blank", rel: "noopener noreferrer", text: "Lihat toko" }),
    );
    const toggle = h("button", { class: "a-side__toggle", type: "button", "aria-expanded": "false", text: "Menu", onclick: () => {
      const open = nav.dataset.open !== "true";
      nav.dataset.open = String(open);
      toggle.setAttribute("aria-expanded", String(open));
    } });
    const side = h("aside", { class: "a-side" },
      h("div", { class: "a-side__brand" }, h("img", { src: "/assets/img/logo.webp", alt: "Keripik Goyang", width: "640", height: "356" }), toggle),
      nav,
      h("div", { class: "a-user" }, h("strong", { text: S.me.username }), h("span", { class: "a-muted", style: "color:rgba(255,243,216,.7)", text: S.me.role === "owner" ? "Pemilik" : "Staf" }),
        h("div", { class: "a-actions", style: "margin-top:.4rem" },
          h("button", { class: "link-btn", type: "button", text: "Ganti kata sandi", onclick: changePassword }),
          h("button", { class: "link-btn", type: "button", text: "Keluar", onclick: async () => { try { await api("/api/admin/logout", { method: "POST" }); } catch { /* leaving anyway */ } showLogin(); } }))),
    );
    return h("div", { class: "a-shell" }, side, h("main", { class: "a-main", id: "adm-main", tabindex: "-1" }, content));
  }

  function changePassword() {
    const current = input({ type: "password", autocomplete: "current-password" });
    const next = input({ type: "password", autocomplete: "new-password" });
    dialog({
      title: "Ganti kata sandi",
      body: h("div", { class: "a-form" }, field("Kata sandi saat ini", current), field("Kata sandi baru", next, "Minimal 10 karakter, kombinasi huruf dan angka atau simbol, tidak memuat nama pengguna.")),
      actions: [
        { label: "Batal", run: async (close) => close() },
        { label: "Simpan", kind: "primary", run: async () => {
          await api("/api/admin/password", { method: "POST", body: { current: current.value, next: next.value } });
          showLogin("Kata sandi diganti. Silakan masuk dengan kata sandi baru.");
          doc.querySelector(".a-dialog")?.remove();
        } },
      ],
    });
  }

  function parseHash() {
    const [path, query = ""] = (location.hash || "#/ringkasan").slice(1).split("?");
    const parts = path.split("/").filter(Boolean);
    return { name: parts[0] || "ringkasan", id: parts[1], query: new URLSearchParams(query) };
  }

  const VIEWS = { ringkasan: viewSummary, pesanan: viewOrders, katalog: viewCatalog, pengiriman: viewShipping, promo: viewPromos, pengaturan: viewSettings, pengguna: viewUsers, log: viewAudit };

  async function render() {
    if (!S.me) return;
    const route = parseHash();
    const view = route.name === "pesanan" && route.id ? viewOrder : VIEWS[route.name];
    if (!view || ((route.name === "pengguna" || route.name === "log") && S.me.role !== "owner")) {
      location.hash = "#/ringkasan";
      return;
    }
    const slot = h("div", {}, h("p", { class: "a-muted", text: "Memuat..." }));
    rootEl.replaceChildren(shell(route.name, slot));
    try {
      const content = await view(route);
      slot.replaceChildren(content);
    } catch (error) {
      if (error instanceof SessionEnded) return;
      slot.replaceChildren(h("div", { class: "alert alert--error", role: "alert" }, icon("alert"), h("div", {}, h("p", { text: error.message }), h("button", { class: "btn btn--dark btn--sm", type: "button", text: "Coba lagi", onclick: render }))));
    }
    $("#adm-main")?.focus({ preventScroll: true });
  }

  window.addEventListener("hashchange", render);

  /* ---------------------------------------------------------------- summary */
  async function viewSummary() {
    const [s, st] = await Promise.all([api("/api/admin/summary"), api("/api/admin/settings")]);
    S.settings = st;
    const c = s.counts;
    const stat = (label, n, href, warn) => h("a", { class: `a-stat${warn && n ? " a-stat--warn" : ""}`, href }, h("b", { text: String(n ?? 0) }), h("span", { text: label }));
    const open = st.readiness.orderingOpen;
    const failing = st.readiness.checks.filter((x) => x.required && !x.ok);
    return h("div", {},
      h("h1", { text: "Ringkasan" }),
      h("div", { class: `a-switch ${open ? "a-switch--on" : "a-switch--off"}` },
        h("strong", { text: open ? "Pemesanan langsung: TERBUKA" : "Pemesanan langsung: TERTUTUP" }),
        h("span", { text: open ? "Pelanggan bisa memesan di website." : st.settings.ordering_enabled ? "Sakelar menyala, tetapi toko tertutup karena daftar kesiapan belum lengkap." : "Pelanggan melihat tombol Shopee dan TikTok Shop saja." }),
        h("a", { class: "btn btn--dark btn--sm", href: "#/pengaturan", text: "Kelola kesiapan" })),
      failing.length ? h("div", { class: "alert alert--warn" }, icon("alert"), h("div", {}, h("p", { text: "Yang masih perlu dilengkapi sebelum toko bisa dibuka:" }), h("ul", {}, failing.map((x) => h("li", { text: x.detail ? `${x.label}. ${x.detail}` : x.label }))))) : null,
      h("div", { style: "height:1rem" }),
      h("div", { class: "a-grid a-grid--4" },
        stat("Perlu verifikasi pembayaran", s.awaitingVerification, "#/pesanan?status=payment_verification", true),
        stat("Perlu perhatian", s.attention, "#/pesanan?attention=1", true),
        stat("Menunggu pembayaran", c.pending_payment, "#/pesanan?status=pending_payment"),
        stat("Dibayar, siap diproses", c.paid, "#/pesanan?status=paid", true),
        stat("Diproses", c.processing, "#/pesanan?status=processing"),
        stat("Siap dikirim", c.ready_to_ship, "#/pesanan?status=ready_to_ship"),
        stat("Dalam pengiriman", c.shipped, "#/pesanan?status=shipped"),
        stat("Selesai", c.delivered, "#/pesanan?status=delivered")),
      h("div", { style: "height:1rem" }),
      h("div", { class: "a-grid a-grid--2" },
        h("section", { class: "a-box" }, h("h2", { text: "Penjualan" }),
          h("dl", { class: "a-kv" },
            h("div", {}, h("dt", { text: "Hari ini" }), h("dd", { text: `${s.today.orders} pesanan dibayar · ${rupiah(s.today.revenue)}` })),
            h("div", {}, h("dt", { text: "7 hari" }), h("dd", { text: `${s.last7days.orders} pesanan dibayar · ${rupiah(s.last7days.revenue)}` }))),
          h("p", { class: "a-muted", text: "Dihitung dari pesanan yang sudah dibayar dan tidak dibatalkan atau dikembalikan." })),
        h("section", { class: "a-box" }, h("h2", { text: "Stok menipis" }),
          s.lowStock.length ? h("ul", { class: "a-list" }, s.lowStock.map((p) => h("li", { text: `${p.name}: tersedia ${p.available} pack` }))) : h("p", { class: "a-muted", text: "Stok semua produk aktif masih cukup." }),
          S.me.role === "owner" ? h("p", {}, h("a", { href: "#/katalog", text: "Atur stok" })) : null)));
  }

  /* ---------------------------------------------------------------- orders list */
  async function viewOrders(route) {
    const q = Object.fromEntries(route.query);
    const params = new URLSearchParams();
    for (const key of ["q", "status", "attention", "from", "to", "page"]) if (q[key]) params.set(key, q[key]);
    const data = await api(`/api/admin/orders?${params}`);
    const go = (patch) => {
      const next = new URLSearchParams(route.query);
      for (const [k, v] of Object.entries(patch)) (v === "" || v === null || v === false ? next.delete(k) : next.set(k, v));
      if (!("page" in patch)) next.delete("page");
      location.hash = `#/pesanan${next.toString() ? `?${next}` : ""}`;
    };
    const search = input({ type: "search", value: q.q || "", placeholder: "Nomor pesanan, nama, atau nomor WhatsApp", "aria-label": "Cari pesanan" });
    const status = select([["", "Semua status"], ...Object.entries(STATUS).map(([k, [l]]) => [k, l])], q.status, { "aria-label": "Status" });
    const from = input({ type: "date", value: q.from || "", "aria-label": "Dari tanggal" });
    const to = input({ type: "date", value: q.to || "", "aria-label": "Sampai tanggal" });
    const attention = checkbox({ id: "f-att", checked: q.attention === "1" });
    const apply = () => go({ q: search.value.trim(), status: status.value, from: from.value, to: to.value, attention: attention.checked ? "1" : "" });
    search.addEventListener("keydown", (e) => e.key === "Enter" && apply());
    const pages = Math.max(1, Math.ceil(data.total / data.pageSize));
    return h("div", {},
      h("h1", { text: "Pesanan" }),
      h("div", { class: "a-filters" },
        field("Cari", search), field("Status", status), field("Dari", from), field("Sampai", to),
        h("div", { class: "a-actions" }, h("button", { class: "btn btn--dark btn--sm", type: "button", text: "Terapkan", onclick: apply }), h("button", { class: "link-btn", type: "button", text: "Atur ulang", onclick: () => (location.hash = "#/pesanan") })),
        h("label", { class: "a-check a-form__full", for: "f-att" }, attention, "Hanya yang perlu perhatian")),
      table([
        { head: "Nomor", cell: (r) => h("a", { href: `#/pesanan/${r.id}`, text: r.code }) },
        { head: "Tanggal", cell: (r) => fmtDate(r.created_at) },
        { head: "Pelanggan", cell: (r) => h("span", {}, r.customer_name ?? "-", h("br"), h("span", { class: "a-muted", text: r.customer_phone ? `+${r.customer_phone}` : "" })) },
        { head: "Isi pesanan", cell: (r) => h("span", { class: "a-clip", text: r.items ?? "" }) },
        { head: "Total", num: true, cell: (r) => rupiah(r.total) },
        { head: "Bayar", cell: (r) => METHOD[r.payment_method] ?? r.payment_method ?? "-" },
        { head: "Status", cell: (r) => h("span", {}, badge(r.status), r.attention ? [" ", h("span", { class: "a-badge a-badge--flag", title: ATTENTION[r.attention] ?? r.attention, text: "Perhatian" })] : null) },
      ], data.rows, { empty: "Tidak ada pesanan yang cocok dengan filter ini." }),
      h("div", { class: "a-pager" },
        h("span", { class: "a-muted", text: `${data.total} pesanan · halaman ${data.page} dari ${pages}` }),
        h("div", { class: "a-actions" },
          h("button", { class: "btn btn--ghost-dark btn--sm", type: "button", disabled: data.page <= 1, text: "Sebelumnya", onclick: () => go({ page: data.page - 1 }) }),
          h("button", { class: "btn btn--ghost-dark btn--sm", type: "button", disabled: data.page >= pages, text: "Berikutnya", onclick: () => go({ page: data.page + 1 }) }))));
  }

  /* ---------------------------------------------------------------- one order */
  const ACTIONS = {
    processing: ["Mulai proses", "dark"], ready_to_ship: ["Siap dikirim", "dark"], shipped: ["Tandai dikirim", "primary"], delivered: ["Tandai selesai", "primary"],
    cancelled: ["Batalkan pesanan", "danger"], refunded: ["Tandai dikembalikan (refund)", "danger"],
  };

  async function viewOrder(route) {
    const id = Number(route.id);
    const d = await api(`/api/admin/orders/${id}`);
    const o = d.order;
    const reload = () => render();
    const owner = S.me.role === "owner";

    const info = h("div", { class: "a-grid a-grid--2" },
      h("section", { class: "a-box" }, h("h2", { text: "Pelanggan" }),
        h("dl", { class: "a-kv" },
          h("div", {}, h("dt", { text: "Nama" }), h("dd", { text: o.customer_name ?? "-" })),
          h("div", {}, h("dt", { text: "WhatsApp" }), h("dd", {}, o.customer_phone ? [`+${o.customer_phone} `, h("a", { href: d.customerWhatsApp, target: "_blank", rel: "noopener noreferrer", text: "Chat" })] : "-")),
          h("div", {}, h("dt", { text: "E-mail" }), h("dd", { text: o.customer_email ?? "-" })),
          h("div", {}, h("dt", { text: "Alamat" }), h("dd", { text: [o.address_line, o.village, o.district && `Kec. ${o.district}`, o.city, o.province, o.postal_code].filter(Boolean).join(", ") || "-" })),
          h("div", {}, h("dt", { text: "Catatan kurir" }), h("dd", { text: o.delivery_notes ?? "-" })),
          h("div", {}, h("dt", { text: "Persetujuan" }), h("dd", { text: fmtDate(o.consent_at) })))),
      h("section", { class: "a-box" }, h("h2", { text: "Pesanan" }),
        h("dl", { class: "a-kv" },
          h("div", {}, h("dt", { text: "Dibuat" }), h("dd", { text: fmtDate(o.created_at) })),
          h("div", {}, h("dt", { text: "Pembayaran" }), h("dd", { text: METHOD[o.payment_method] ?? o.payment_method })),
          h("div", {}, h("dt", { text: "Dibayar" }), h("dd", { text: fmtDate(o.paid_at) })),
          h("div", {}, h("dt", { text: "Batas bayar" }), h("dd", { text: fmtDate(o.payment_expires_at) })),
          h("div", {}, h("dt", { text: "Stok" }), h("dd", { text: { reserved: "Ditahan (belum dibayar)", committed: "Terjual", released: "Dilepas" }[o.stock_state] ?? o.stock_state })),
          o.cancel_reason ? h("div", {}, h("dt", { text: "Alasan batal" }), h("dd", { text: o.cancel_reason })) : null,
          o.anonymized_at ? h("div", {}, h("dt", { text: "Data pribadi" }), h("dd", { text: `Dihapus ${fmtDate(o.anonymized_at)}` })) : null)));

    const items = h("section", { class: "a-box" }, h("h2", { text: "Isi pesanan" }),
      table([
        { head: "Item", cell: (i) => h("span", {}, h("strong", { text: i.label }), h("br"), h("span", { class: "a-muted", text: i.line_type === "bundle" ? `Isi per bundling: ${i.detail}` : i.detail })) },
        { head: "Jumlah", num: true, cell: (i) => String(i.qty) },
        { head: "Harga satuan", num: true, cell: (i) => rupiah(i.unit_price) },
        { head: "Total", num: true, cell: (i) => rupiah(i.line_total) },
      ], d.items),
      h("dl", { class: "a-kv", style: "margin-top:.8rem;max-width:26rem;margin-left:auto" },
        h("div", {}, h("dt", { text: "Subtotal" }), h("dd", { text: rupiah(o.subtotal) })),
        o.bundle_savings > 0 ? h("div", {}, h("dt", { text: "Hemat bundling" }), h("dd", { text: rupiah(o.bundle_savings) })) : null,
        o.discount_amount > 0 ? h("div", {}, h("dt", { text: `Diskon ${o.discount_code ?? ""}` }), h("dd", { text: `- ${rupiah(o.discount_amount)}` })) : null,
        h("div", {}, h("dt", { text: o.shipping_label ?? "Ongkir" }), h("dd", { text: rupiah(o.shipping_fee) })),
        o.service_fee > 0 ? h("div", {}, h("dt", { text: "Biaya layanan" }), h("dd", { text: rupiah(o.service_fee) })) : null,
        h("div", {}, h("dt", { text: "Total" }), h("dd", { text: rupiah(o.total) }))));

    /* payments and proofs */
    const payments = h("section", { class: "a-box" }, h("h2", { text: "Pembayaran dan bukti transfer" }),
      table([
        { head: "Metode", cell: (p) => METHOD[p.method] ?? p.method },
        { head: "Nominal", num: true, cell: (p) => rupiah(p.amount) },
        { head: "Status", cell: (p) => PAYMENT_STATUS[p.status] ?? p.status },
        { head: "Rincian", cell: (p) => h("span", { class: "a-muted" }, [p.va_number && `VA ${p.va_bank?.toUpperCase() ?? ""} ${p.va_number}`, p.gateway_order_id && `ID gateway ${p.gateway_order_id}`, p.error && `Galat: ${p.error}`].filter(Boolean).join(" · ")) },
        { head: "Batas", cell: (p) => fmtDate(p.expires_at) },
      ], d.payments, { empty: "Belum ada pembayaran dibuat." }),
      d.proofs.length ? h("div", { style: "margin-top:.8rem;display:grid;gap:.5rem" }, d.proofs.map((p) => proofRow(p, o, reload))) : null,
      AWAITING_GATEWAY(d) ? h("p", {}, h("button", { class: "btn btn--dark btn--sm", type: "button", text: "Periksa ulang ke gateway", onclick: async () => { try { await api(`/api/admin/orders/${id}/recheck`, { method: "POST", body: {} }); toast("Status pembayaran diperiksa."); reload(); } catch (e) { fail(e); } } })) : null);

    /* attention */
    const attention = o.attention ? h("div", { class: "alert alert--error", role: "alert" }, icon("alert"), h("div", {}, h("p", { text: `Perlu perhatian: ${ATTENTION[o.attention] ?? o.attention}` }),
      h("button", { class: "btn btn--dark btn--sm", type: "button", text: "Tandai sudah ditangani", onclick: () => {
        const note = textarea({ placeholder: "Apa yang sudah dilakukan? (wajib)" });
        dialog({ title: "Tandai sudah ditangani", body: field("Catatan penanganan", note, "Tersimpan di riwayat pesanan."), actions: [
          { label: "Batal", run: async (c) => c() },
          { label: "Simpan", kind: "primary", run: async (c) => { await api(`/api/admin/orders/${id}/attention/clear`, { method: "POST", body: { note: note.value } }); c(); toast("Tercatat."); reload(); } },
        ] });
      } }))) : null;

    /* actions */
    const actionButtons = (o.next ?? []).filter((to) => ACTIONS[to]).filter((to) => !(to === "refunded" && !owner)).map((to) => {
      const [label, kind] = ACTIONS[to];
      return h("button", { class: `btn btn--sm ${kind === "primary" ? "btn--primary" : kind === "danger" ? "btn--ghost-dark" : "btn--dark"}`, type: "button", text: label, onclick: () => changeStatus(d, to, reload) });
    });
    const canTrack = ["paid", "processing", "ready_to_ship", "shipped", "delivered"].includes(o.status);
    const courier = input({ value: o.tracking_courier ?? "", placeholder: "Contoh: JNE", maxlength: 40, "aria-label": "Kurir" });
    const number = input({ value: o.tracking_number ?? "", placeholder: "Nomor resi", maxlength: 60, "aria-label": "Nomor resi" });
    const note = textarea({ maxlength: 1000, "aria-label": "Catatan internal" });
    note.value = o.admin_note ?? "";
    const flow = h("section", { class: "a-box" }, h("h2", { text: "Tindakan" }),
      h("p", {}, "Status saat ini: ", badge(o.status)),
      actionButtons.length ? h("div", { class: "a-actions" }, actionButtons) : h("p", { class: "a-muted", text: "Tidak ada perubahan status yang tersedia untuk pesanan ini." }),
      o.status === "pending_payment" || o.status === "payment_verification" ? h("p", { class: "a-muted", text: "Status \"Dibayar\" tidak bisa diatur manual. Itu terjadi otomatis setelah notifikasi pembayaran terverifikasi, atau saat Anda menyetujui bukti transfer di atas." }) : null,
      canTrack ? h("div", { class: "a-form a-form--2", style: "margin-top:1rem" }, field("Kurir", courier), field("Nomor resi", number),
        h("div", { class: "a-form__full" }, h("button", { class: "btn btn--dark btn--sm", type: "button", text: "Simpan nomor resi", onclick: async () => {
          try { await api(`/api/admin/orders/${id}/tracking`, { method: "POST", body: { courier: courier.value, number: number.value } }); toast("Nomor resi disimpan. Pelanggan melihatnya di halaman pesanan."); reload(); } catch (e) { fail(e); }
        } }))) : null,
      h("div", { style: "margin-top:1rem" }, field("Catatan internal (tidak terlihat pelanggan)", note),
        h("button", { class: "btn btn--ghost-dark btn--sm", type: "button", text: "Simpan catatan", onclick: async () => { try { await api(`/api/admin/orders/${id}/note`, { method: "POST", body: { note: note.value } }); toast("Catatan disimpan."); } catch (e) { fail(e); } } })),
      owner && ["delivered", "cancelled", "refunded"].includes(o.status) && !o.anonymized_at ? h("div", { style: "margin-top:1rem" }, h("button", { class: "btn btn--ghost-dark btn--sm", type: "button", text: "Hapus data pribadi pelanggan (UU PDP)", onclick: async () => {
        if (!(await confirmBox("Hapus data pribadi?", "Nama, nomor WhatsApp, e-mail, alamat, catatan, dan bukti transfer dihapus permanen. Nomor pesanan dan nominal tetap untuk pembukuan. Tindakan ini tidak bisa dibatalkan.", "Ya, hapus", "danger"))) return;
        try { await api(`/api/admin/orders/${id}/anonymize`, { method: "POST", body: {} }); toast("Data pribadi dihapus."); reload(); } catch (e) { fail(e); }
      } })) : null);

    const events = h("section", { class: "a-box" }, h("h2", { text: "Riwayat" }),
      h("ol", { class: "a-timeline" }, [...d.events].reverse().map((e) => h("li", {}, `${e.type.replace("status:", "→ ")}${e.from_status ? ` (dari ${STATUS[e.from_status]?.[0] ?? e.from_status})` : ""}${e.note ? `: ${e.note}` : ""}`, h("small", { text: `${fmtDate(e.at)} · ${e.actor}` })))));

    return h("div", {},
      h("div", { class: "a-bar" }, h("h1", { text: o.code }), h("div", { class: "a-actions" }, badge(o.status), h("a", { class: "btn btn--ghost-dark btn--sm", href: "#/pesanan", text: "Kembali ke daftar" }))),
      attention, info, h("div", { style: "height:1rem" }), items, h("div", { style: "height:1rem" }), payments, h("div", { style: "height:1rem" }), flow, h("div", { style: "height:1rem" }), events);
  }

  const AWAITING_GATEWAY = (d) => ["pending_payment", "payment_verification"].includes(d.order.status) && d.payments.some((p) => p.status === "pending" && p.provider === "midtrans");

  function changeStatus(d, to, reload) {
    const o = d.order;
    const id = o.id;
    const needsReason = to === "cancelled";
    const note = textarea({ maxlength: 300, placeholder: needsReason ? "Alasan (ditampilkan ke pelanggan di halaman pesanan)" : "Catatan (opsional)" });
    const goodsHere = ["paid", "processing", "ready_to_ship"].includes(o.status);
    const restock = checkbox({ id: "chk-restock", checked: goodsHere });
    const sold = o.stock_state === "committed" && (to === "cancelled" || to === "refunded");
    const body = h("div", { class: "a-form" },
      h("p", { text: `Ubah status dari "${STATUS[o.status][0]}" menjadi "${STATUS[to][0]}"?` }),
      to === "shipped" && !o.tracking_number ? h("div", { class: "alert alert--warn" }, icon("alert"), h("p", { text: "Nomor resi belum diisi. Pelanggan tidak akan melihat resi sampai Anda menyimpannya." })) : null,
      to === "cancelled" || to === "refunded" ? field(needsReason ? "Alasan pembatalan" : "Catatan", note) : null,
      sold ? h("label", { class: "a-check", for: "chk-restock" }, restock, "Kembalikan pack ke stok (barang masih ada di gudang)") : null,
      to === "refunded" ? h("p", { class: "a-muted", text: "Ini hanya mencatat status. Pengembalian uang dilakukan terpisah lewat gateway atau bank." }) : null);
    dialog({ title: ACTIONS[to][0], body, actions: [
      { label: "Batal", run: async (c) => c() },
      { label: "Ya, lanjutkan", kind: to === "cancelled" || to === "refunded" ? "danger" : "primary", run: async (c) => {
        await api(`/api/admin/orders/${id}/status`, { method: "POST", body: { to, note: note.value.trim() || undefined, restock: sold ? restock.checked : undefined } });
        c();
        toast("Status diperbarui.");
        reload();
      } },
    ] });
  }

  function proofRow(p, order, reload) {
    const verdict = p.verdict === "approved" ? "Diterima" : p.verdict === "rejected" ? "Ditolak" : "Menunggu pemeriksaan";
    return h("div", { class: "a-proof" },
      h("div", {}, h("strong", { text: `Bukti #${p.id}` }), ` · ${fmtDate(p.uploaded_at)} · ${Math.round(p.size / 1024)} KB · `, h("span", { class: `a-badge a-badge--${p.verdict === "approved" ? "ok" : p.verdict === "rejected" ? "bad" : "wait"}`, text: verdict }), p.note ? h("span", { class: "a-muted", text: ` · ${p.note}` }) : null),
      h("div", { class: "a-actions" },
        h("button", { class: "btn btn--dark btn--sm", type: "button", text: "Lihat bukti", onclick: () => viewProof(p, order, reload) })));
  }

  async function viewProof(p, order, reload) {
    let url;
    try {
      const response = await api(`/api/admin/proofs/${p.id}/file`, { raw: true });
      url = URL.createObjectURL(await response.blob());
    } catch (error) {
      return fail(error);
    }
    const note = textarea({ placeholder: "Catatan untuk riwayat (opsional, misalnya alasan penolakan)" });
    const media = p.mime.startsWith("image/") ? h("img", { src: url, alt: `Bukti transfer #${p.id}` }) : h("a", { class: "btn btn--dark btn--sm", href: url, target: "_blank", rel: "noopener noreferrer", text: "Buka PDF di tab baru" });
    const decided = p.verdict === "approved" || p.verdict === "rejected"; // a new proof is "pending", which is not a decision
    const act = (verdict) => async (close) => {
      await api(`/api/admin/proofs/${p.id}/review`, { method: "POST", body: { verdict, note: note.value.trim() || undefined } });
      close();
      toast(verdict === "approved" ? "Pembayaran disetujui. Pesanan berstatus Dibayar." : "Bukti ditolak. Pelanggan bisa mengunggah ulang.");
      reload();
    };
    dialog({
      title: `Bukti transfer #${p.id}`,
      body: h("div", { class: "a-form" }, h("p", { class: "a-muted", text: `Nominal yang harus diterima: ${rupiah(order.total)}. Cocokkan dengan mutasi rekening sebelum menyetujui.` }), media, decided ? h("p", { text: `Keputusan: ${p.verdict === "approved" ? "diterima" : "ditolak"} (${fmtDate(p.verdict_at)})` }) : field("Catatan", note)),
      actions: decided
        ? [{ label: "Tutup", run: async (c) => { URL.revokeObjectURL(url); c(); } }]
        : [{ label: "Tutup", run: async (c) => { URL.revokeObjectURL(url); c(); } }, { label: "Tolak bukti", kind: "danger", run: act("rejected") }, { label: "Setujui: tandai dibayar", kind: "primary", run: act("approved") }],
    });
  }

  /* ---------------------------------------------------------------- catalogue, bundles and stock */
  async function viewCatalog() {
    const data = await api("/api/admin/catalog");
    const owner = S.me.role === "owner";
    const save = async (fn) => {
      try {
        await fn();
        toast("Tersimpan.");
        render();
      } catch (error) {
        fail(error);
      }
    };
    const productBox = (p) => {
      const price = input({ type: "number", min: 1000, max: 10000000, step: 500, value: p.price ?? "", placeholder: "Belum diisi", disabled: !owner });
      const max = input({ type: "number", min: 1, max: 200, value: p.maxPerOrder, disabled: !owner });
      const enabled = checkbox({ id: `en-${p.sku}`, checked: p.enabled, disabled: !owner });
      const onHand = input({ type: "number", min: 0, step: 1, value: p.onHand, disabled: !owner });
      const stockNote = input({ placeholder: "Catatan (misalnya: batch baru masuk)", maxlength: 200, disabled: !owner });
      return h("section", { class: "a-box" }, h("h2", { text: p.name }),
        h("p", { class: "a-muted", text: `${p.sku} · ${p.weightG} g` }),
        h("div", { class: "a-form a-form--3" }, field("Harga satuan (Rp)", price, p.price === null ? "Wajib diisi agar toko bisa dibuka." : null), field("Maksimal per pesanan", max),
          h("label", { class: "a-check", for: `en-${p.sku}` }, enabled, "Dijual")),
        owner ? h("p", {}, h("button", { class: "btn btn--dark btn--sm", type: "button", text: "Simpan produk", onclick: () => save(() => api(`/api/admin/products/${p.sku}`, { method: "PUT", body: { price: numOrNull(price), maxPerOrder: Number(max.value), enabled: enabled.checked } })) })) : null,
        h("hr"),
        h("dl", { class: "a-kv" }, h("div", {}, h("dt", { text: "Stok di gudang" }), h("dd", { text: `${p.onHand} pack` })), h("div", {}, h("dt", { text: "Ditahan pesanan" }), h("dd", { text: `${p.reserved} pack` })), h("div", {}, h("dt", { text: "Tersedia" }), h("dd", { text: `${p.available} pack` }))),
        owner ? h("div", { class: "a-form a-form--2", style: "margin-top:.8rem" }, field("Atur jumlah stok (hasil hitung fisik)", onHand, `Tidak boleh di bawah ${p.reserved} pack yang sedang dipesan.`), field("Catatan", stockNote),
          h("div", { class: "a-form__full" }, h("button", { class: "btn btn--dark btn--sm", type: "button", text: "Simpan stok", onclick: () => save(() => api(`/api/admin/products/${p.sku}/stock`, { method: "POST", body: { onHand: Number(onHand.value), note: stockNote.value.trim() || undefined } })) }))) : null);
    };
    const bundleBox = (b) => {
      const price = input({ type: "number", min: 1000, step: 500, value: b.price ?? "", placeholder: "Tidak dipakai", disabled: !owner });
      const type = select([["", "Tanpa diskon"], ["percent", "Persen (%)"], ["amount", "Potongan nominal (Rp)"]], b.discountType, { disabled: !owner });
      const value = input({ type: "number", min: 1, value: b.discountValue ?? "", disabled: !owner });
      const enabled = checkbox({ id: `be-${b.code}`, checked: b.enabled, disabled: !owner });
      return h("section", { class: "a-box" }, h("h2", { text: b.name }), h("p", { class: "a-muted", text: `${b.totalPacks} pack · ${b.description}` }),
        h("div", { class: "a-form a-form--3" }, field("Harga bundling tetap (Rp)", price, "Jika diisi, ini yang dipakai. Kosongkan untuk memakai diskon."), field("Jenis diskon", type), field("Nilai diskon", value),
          h("label", { class: "a-check", for: `be-${b.code}` }, enabled, "Dijual")),
        owner ? h("p", {}, h("button", { class: "btn btn--dark btn--sm", type: "button", text: "Simpan bundling", onclick: () => save(() => api(`/api/admin/bundles/${b.code}`, { method: "PUT", body: { price: numOrNull(price), discountType: type.value || null, discountValue: type.value ? Number(value.value) : null, enabled: enabled.checked } })) })) : null,
        table([
          { head: "Komposisi", cell: (c) => h("span", {}, h("strong", { text: `Pilihan ${c.id}` }), h("br"), h("span", { class: "a-muted", text: c.label }), c.problem ? h("span", { class: "a-badge a-badge--bad", text: ` ${c.problem}` }) : null, c.disabledProducts.length ? h("span", { class: "a-badge a-badge--wait", text: ` tidak dijual: ${c.disabledProducts.join(", ")} dimatikan` }) : null) },
          { head: "Harga normal", num: true, cell: (c) => rupiah(c.regularPrice) },
          { head: "Harga bundling", num: true, cell: (c) => (c.price === null ? "belum diisi" : rupiah(c.price)) },
          { head: "Hemat", num: true, cell: (c) => (c.savings > 0 ? rupiah(c.savings) : "-") },
          { head: "Bisa dijual", num: true, cell: (c) => `${c.maxQty}` },
          { head: "Aktif", cell: (c) => { const box = checkbox({ checked: c.enabled, disabled: !owner, "aria-label": `Pilihan ${c.id} aktif` }); box.addEventListener("change", () => save(() => api(`/api/admin/bundles/${b.code}/compositions/${c.id}`, { method: "PUT", body: { enabled: box.checked } }))); return box; } },
        ], b.compositions));
    };
    return h("div", {},
      h("h1", { text: "Produk, bundling, dan stok" }),
      !owner ? h("div", { class: "alert alert--info" }, icon("info"), h("p", { text: "Anda masuk sebagai staf: halaman ini hanya bisa dilihat. Perubahan harga dan stok khusus pemilik." })) : null,
      h("div", { class: "a-grid a-grid--2" }, data.products.map(productBox)),
      h("h2", { style: "margin:1.5rem 0 .6rem", text: "Bundling" }),
      h("div", { class: "a-grid" }, data.bundles.map(bundleBox)),
      h("h2", { style: "margin:1.5rem 0 .6rem", text: "Pergerakan stok terakhir" }),
      table([
        { head: "Waktu", cell: (m) => fmtDate(m.at) }, { head: "Produk", cell: (m) => m.sku },
        { head: "Gudang", num: true, cell: (m) => (m.d_on_hand > 0 ? `+${m.d_on_hand}` : String(m.d_on_hand)) }, { head: "Ditahan", num: true, cell: (m) => (m.d_reserved > 0 ? `+${m.d_reserved}` : String(m.d_reserved)) },
        { head: "Sebab", cell: (m) => ({ reserve: "Pesanan dibuat", release: "Pesanan batal atau kedaluwarsa", sale: "Terjual (dibayar)", restock: "Stok dikembalikan", adjust: "Penyesuaian manual" }[m.reason] ?? m.reason) }, { head: "Catatan", cell: (m) => m.note ?? "" },
      ], data.movements, { empty: "Belum ada pergerakan stok." }));
  }

  /* ---------------------------------------------------------------- shipping rates */
  const PROVINCES_KEY = "provinces";
  async function viewShipping() {
    const owner = S.me.role === "owner";
    const [{ rates }, store] = await Promise.all([api("/api/admin/shipping-rates"), api("/api/store")]);
    S.settings = S.settings || null;
    const provinces = [["*", "Semua provinsi"], ...store.provinces.map((p) => [p, p])];
    const form = (rate = {}) => {
      const f = {
        courier: input({ value: rate.courier ?? "", maxlength: 40, placeholder: "Contoh: JNE" }), service: input({ value: rate.service ?? "", maxlength: 40, placeholder: "Contoh: REG" }),
        province: select(provinces, rate.province ?? "*"), city: input({ value: rate.city ?? "", maxlength: 60, placeholder: "Opsional: nama kota memuat teks ini" }),
        baseFee: input({ type: "number", min: 0, step: 500, value: rate.base_fee ?? "" }), basePacks: input({ type: "number", min: 1, value: rate.base_packs ?? 2 }), extraFee: input({ type: "number", min: 0, step: 500, value: rate.extra_fee ?? 0 }),
        etaMin: input({ type: "number", min: 0, value: rate.eta_min_days ?? "" }), etaMax: input({ type: "number", min: 0, value: rate.eta_max_days ?? "" }), enabled: checkbox({ id: "rt-en", checked: rate.enabled !== 0 }),
      };
      const body = () => ({ courier: f.courier.value, service: f.service.value, province: f.province.value, city: strOrNull(f.city), baseFee: numOrNull(f.baseFee), basePacks: numOrNull(f.basePacks) ?? 1, extraFee: numOrNull(f.extraFee) ?? 0, etaMinDays: numOrNull(f.etaMin), etaMaxDays: numOrNull(f.etaMax), enabled: f.enabled.checked });
      const node = h("div", { class: "a-form a-form--3" }, field("Kurir", f.courier), field("Layanan", f.service), field("Provinsi", f.province), field("Kota (opsional)", f.city, "Tarif khusus kota menggantikan tarif provinsi."),
        field("Biaya dasar (Rp)", f.baseFee), field("Pack dalam biaya dasar", f.basePacks), field("Biaya tiap pack tambahan (Rp)", f.extraFee), field("Estimasi minimal (hari)", f.etaMin), field("Estimasi maksimal (hari)", f.etaMax),
        h("label", { class: "a-check", for: "rt-en" }, f.enabled, "Aktif"));
      return { node, body };
    };
    const edit = (rate) => {
      const { node, body } = form(rate);
      dialog({ title: rate ? "Ubah tarif" : "Tambah tarif", body: node, actions: [
        { label: "Batal", run: async (c) => c() },
        { label: "Simpan", kind: "primary", run: async (c) => { await api(rate ? `/api/admin/shipping-rates/${rate.id}` : "/api/admin/shipping-rates", { method: rate ? "PUT" : "POST", body: body() }); c(); toast("Tarif disimpan."); render(); } },
      ] });
    };
    return h("div", {},
      h("div", { class: "a-bar" }, h("h1", { text: "Tarif pengiriman" }), owner ? h("button", { class: "btn btn--primary btn--sm", type: "button", text: "Tambah tarif", onclick: () => edit(null) }) : null),
      h("div", { class: "alert alert--info" }, icon("info"), h("p", { text: "Belum ada integrasi API kurir: semua tarif di sini diisi manual oleh toko dan itulah yang ditampilkan ke pelanggan. Biaya = biaya dasar untuk sejumlah pack tertentu, ditambah biaya per pack tambahan." })),
      h("div", { style: "height:1rem" }),
      table([
        { head: "Layanan", cell: (r) => `${r.courier} ${r.service}` },
        { head: "Tujuan", cell: (r) => `${r.province === "*" ? "Semua provinsi" : r.province}${r.city ? ` · kota ${r.city}` : ""}` },
        { head: "Biaya dasar", num: true, cell: (r) => `${rupiah(r.base_fee)} (sampai ${r.base_packs} pack)` },
        { head: "Per pack tambahan", num: true, cell: (r) => rupiah(r.extra_fee) },
        { head: "Estimasi", cell: (r) => (r.eta_min_days == null && r.eta_max_days == null ? "-" : `${r.eta_min_days ?? r.eta_max_days}${r.eta_max_days != null && r.eta_max_days !== r.eta_min_days ? `-${r.eta_max_days}` : ""} hari`) },
        { head: "Status", cell: (r) => h("span", { class: `a-badge a-badge--${r.enabled ? "ok" : "bad"}`, text: r.enabled ? "Aktif" : "Nonaktif" }) },
        ...(owner ? [{ head: "", cell: (r) => h("span", { class: "a-actions" }, h("button", { class: "link-btn", type: "button", text: "Ubah", onclick: () => edit(r) }), h("button", { class: "link-btn", type: "button", text: "Hapus", onclick: async () => {
          if (!(await confirmBox("Hapus tarif?", `${r.courier} ${r.service} untuk ${r.province === "*" ? "semua provinsi" : r.province} akan dihapus. Pesanan yang sudah dibuat tidak berubah.`, "Hapus", "danger"))) return;
          try { await api(`/api/admin/shipping-rates/${r.id}`, { method: "DELETE" }); toast("Tarif dihapus."); render(); } catch (e) { fail(e); }
        } })) }] : []),
      ], rates, { empty: "Belum ada tarif. Tanpa tarif, pelanggan tidak bisa memilih pengiriman dan toko tidak bisa dibuka." }));
  }
  void PROVINCES_KEY;

  /* ---------------------------------------------------------------- discount codes */
  async function viewPromos() {
    const owner = S.me.role === "owner";
    const { codes } = await api("/api/admin/discounts");
    const edit = (code) => {
      const f = {
        code: input({ value: code?.code ?? "", maxlength: 30, disabled: Boolean(code), placeholder: "Contoh: HEMAT10" }), type: select([["percent", "Persen (%)"], ["amount", "Potongan nominal (Rp)"], ["free_shipping", "Gratis ongkir"]], code?.type ?? "percent"),
        value: input({ type: "number", min: 1, value: code?.value || "" }), max: input({ type: "number", min: 1, value: code?.max_discount ?? "" }), min: input({ type: "number", min: 0, value: code?.min_subtotal ?? 0 }),
        uses: input({ type: "number", min: 1, value: code?.max_uses ?? "" }), starts: input({ type: "datetime-local", value: code?.starts_at ? code.starts_at.slice(0, 16) : "" }), ends: input({ type: "datetime-local", value: code?.ends_at ? code.ends_at.slice(0, 16) : "" }),
        desc: input({ value: code?.description ?? "", maxlength: 120 }), enabled: checkbox({ id: "dc-en", checked: code ? Boolean(code.enabled) : true }),
      };
      const iso = (el) => (el.value ? new Date(el.value).toISOString() : null);
      dialog({ title: code ? `Ubah kode ${code.code}` : "Tambah kode diskon", body: h("div", { class: "a-form a-form--2" },
        field("Kode", f.code), field("Jenis", f.type), field("Nilai (persen atau Rp)", f.value, "Diabaikan untuk gratis ongkir."), field("Batas potongan (Rp)", f.max, "Untuk diskon persen: potongan maksimal."),
        field("Belanja minimum (Rp)", f.min), field("Batas pemakaian", f.uses, "Kosong = tanpa batas."), field("Mulai berlaku", f.starts, "Waktu setempat browser ini."), field("Berakhir", f.ends), field("Keterangan", f.desc, null, true),
        h("label", { class: "a-check", for: "dc-en" }, f.enabled, "Aktif")), actions: [
        { label: "Batal", run: async (c) => c() },
        { label: "Simpan", kind: "primary", run: async (c) => {
          const body = { code: f.code.value, type: f.type.value, value: f.type.value === "free_shipping" ? 0 : numOrNull(f.value), maxDiscount: numOrNull(f.max), minSubtotal: numOrNull(f.min) ?? 0, maxUses: numOrNull(f.uses), startsAt: iso(f.starts), endsAt: iso(f.ends), enabled: f.enabled.checked, description: strOrNull(f.desc) };
          await api(code ? `/api/admin/discounts/${encodeURIComponent(code.code)}` : "/api/admin/discounts", { method: code ? "PUT" : "POST", body });
          c(); toast("Kode diskon disimpan."); render();
        } },
      ] });
    };
    return h("div", {},
      h("div", { class: "a-bar" }, h("h1", { text: "Kode diskon" }), owner ? h("button", { class: "btn btn--primary btn--sm", type: "button", text: "Tambah kode", onclick: () => edit(null) }) : null),
      h("p", { class: "a-muted", text: "Pelanggan hanya mengetik kodenya. Syarat dan potongan dihitung di server, jadi tidak bisa diakali dari browser." }),
      table([
        { head: "Kode", cell: (c) => h("strong", { text: c.code }) },
        { head: "Potongan", cell: (c) => (c.type === "percent" ? `${c.value}%${c.max_discount ? ` (maks ${rupiah(c.max_discount)})` : ""}` : c.type === "amount" ? rupiah(c.value) : "Gratis ongkir") },
        { head: "Syarat", cell: (c) => [c.min_subtotal ? `min ${rupiah(c.min_subtotal)}` : null, c.starts_at ? `mulai ${fmtDate(c.starts_at)}` : null, c.ends_at ? `sampai ${fmtDate(c.ends_at)}` : null].filter(Boolean).join(" · ") || "-" },
        { head: "Dipakai", num: true, cell: (c) => `${c.uses}${c.max_uses ? ` / ${c.max_uses}` : ""}` },
        { head: "Status", cell: (c) => h("span", { class: `a-badge a-badge--${c.enabled ? "ok" : "bad"}`, text: c.enabled ? "Aktif" : "Nonaktif" }) },
        ...(owner ? [{ head: "", cell: (c) => h("span", { class: "a-actions" }, h("button", { class: "link-btn", type: "button", text: "Ubah", onclick: () => edit(c) }), h("button", { class: "link-btn", type: "button", text: "Hapus", onclick: async () => {
          if (!(await confirmBox("Hapus kode?", `Kode ${c.code} dihapus.`, "Hapus", "danger"))) return;
          try { await api(`/api/admin/discounts/${encodeURIComponent(c.code)}`, { method: "DELETE" }); toast("Kode dihapus."); render(); } catch (e) { fail(e); }
        } })) }] : []),
      ], codes, { empty: "Belum ada kode diskon." }));
  }

  /* ---------------------------------------------------------------- settings and readiness */
  const GROUPS = [
    ["Identitas usaha", "Tampil di footer dan halaman kebijakan.", [
      ["store_name", "Nama toko", "text"], ["legal_name", "Nama badan usaha atau pemilik (untuk halaman kebijakan)", "text"], ["address", "Alamat usaha", "textarea"], ["email", "E-mail usaha", "email"], ["phone", "Telepon usaha", "tel"],
      ["whatsapp", "Nomor WhatsApp customer service", "tel", "Nomor resmi: 6285235794884. Dipakai di semua tombol WhatsApp."], ["business_hours", "Jam layanan", "text", "Tampil apa adanya. Jangan menulis 24 jam kecuali memang dilayani."], ["certifications", "Sertifikasi (hanya yang sudah terverifikasi)", "textarea", "Kosongkan jika belum ada. Tidak ada yang ditampilkan jika kosong."],
    ]],
    ["Kanal lain", "Tautan resmi marketplace.", [["shopee_url", "Tautan Shopee", "url"], ["tiktokshop_url", "Tautan TikTok Shop", "url"]]],
    ["Pembayaran", "Metode dan rekening untuk transfer manual.", [
      ["bank_name", "Nama bank (transfer manual)", "text"], ["bank_account_number", "Nomor rekening", "text", "Pastikan benar: ditampilkan ke pelanggan."], ["bank_account_holder", "Nama pemilik rekening", "text"],
      ["expiry_qris_min", "Batas bayar QRIS (menit)", "number"], ["expiry_va_min", "Batas bayar virtual account (menit)", "number"], ["expiry_manual_min", "Batas bayar transfer manual (menit)", "number"], ["order_max_hours", "Umur maksimal pesanan (jam)", "number"],
    ]],
    ["Pengiriman dan biaya", "", [
      ["free_shipping_min", "Gratis ongkir mulai belanja (Rp)", "number", "Kosongkan untuk tidak ada gratis ongkir."], ["service_fee", "Biaya layanan per pesanan (Rp)", "number", "0 = tidak ada."], ["max_packs_per_order", "Maksimal pack per pesanan", "number"],
      ["shipping_origin", "Kota asal pengiriman", "text"], ["processing_time", "Waktu proses pesanan", "text", "Contoh: 1-2 hari kerja setelah pembayaran."],
    ]],
    ["Kebijakan", "Isi halaman kebijakan. Tinjau bersama ahli hukum sebelum disetujui.", [
      ["return_window_days", "Batas pengajuan pengembalian (hari)", "number"], ["damage_report_hours", "Batas laporan kerusakan (jam)", "number"], ["refund_policy", "Kebijakan refund", "textarea"], ["return_conditions", "Syarat pengembalian", "textarea"],
      ["data_retention", "Lama penyimpanan data pelanggan", "textarea", "Dipakai di Kebijakan Privasi (UU PDP)."], ["policies_updated", "Tanggal pembaruan kebijakan (teks)", "text"],
    ]],
  ];

  async function viewSettings() {
    const data = await api("/api/admin/settings");
    S.settings = data;
    const owner = S.me.role === "owner";
    const s = data.settings;
    const inputs = {};
    const dirty = new Set();
    const mark = (key) => () => dirty.add(key);

    const makeField = ([key, label, type, hint]) => {
      let el;
      if (type === "textarea") el = textarea({ id: `s-${key}`, disabled: !owner });
      else el = input({ id: `s-${key}`, type: type === "number" ? "number" : type === "url" ? "url" : "text", inputmode: type === "tel" ? "tel" : undefined, disabled: !owner });
      el.value = s[key] ?? "";
      el.addEventListener("input", mark(key));
      inputs[key] = { el, type };
      return h("div", { class: `field${type === "textarea" ? " field--full" : ""}` }, h("label", { class: "field__label", for: `s-${key}`, text: label }), el, hint ? h("p", { class: "field__hint", text: hint }) : null);
    };

    const methodBoxes = {};
    const methodsBox = h("div", { class: "a-form a-form--2" }, data.methods.map((m) => {
      const box = checkbox({ id: `m-${m.id}`, checked: Boolean(s.payment_methods[m.id]), disabled: !owner });
      box.addEventListener("change", () => dirty.add("payment_methods"));
      methodBoxes[m.id] = box;
      return h("div", { class: "a-box" }, h("label", { class: "a-check", for: `m-${m.id}` }, box, m.label),
        h("p", { class: "a-muted", text: m.hint }),
        m.enabled ? h("span", { class: `a-badge a-badge--${m.usable ? "ok" : "bad"}`, text: m.usable ? "Aktif dan siap dipakai" : m.reason }) : h("span", { class: "a-badge", text: "Dimatikan" }));
    }));

    const policiesBox = checkbox({ id: "s-policies_approved", checked: s.policies_approved, disabled: !owner });
    policiesBox.addEventListener("change", () => dirty.add("policies_approved"));

    const collect = () => {
      const patch = {};
      for (const key of dirty) {
        if (key === "payment_methods") patch.payment_methods = Object.fromEntries(Object.entries(methodBoxes).map(([id, b]) => [id, b.checked]));
        else if (key === "policies_approved") patch.policies_approved = policiesBox.checked;
        else {
          const { el, type } = inputs[key];
          const raw = el.value.trim();
          patch[key] = raw === "" ? null : type === "number" ? Number(raw) : raw;
        }
      }
      return patch;
    };

    const saveMessage = h("div", { "aria-live": "polite" });
    const saveAll = async () => {
      saveMessage.replaceChildren();
      const patch = collect();
      if (!Object.keys(patch).length) return void toast("Tidak ada perubahan.");
      try {
        await api("/api/admin/settings", { method: "PUT", body: patch });
        toast("Pengaturan disimpan.");
        render();
      } catch (error) {
        saveMessage.replaceChildren(h("div", { class: "alert alert--error", role: "alert" }, icon("alert"), h("p", { text: error.message })));
      }
    };

    const checks = data.readiness.checks;
    const toggleOrdering = async (turnOn) => {
      try {
        await api("/api/admin/settings", { method: "PUT", body: { ordering_enabled: turnOn } });
        toast(turnOn ? "Pemesanan langsung dibuka." : "Pemesanan langsung ditutup.");
        render();
      } catch (error) {
        const failing = error.details?.failing;
        dialog({ title: "Belum bisa dibuka", body: h("div", {}, h("p", { text: error.message }), failing ? h("ul", { class: "a-list" }, failing.map((f) => h("li", { text: f.detail ? `${f.label}. ${f.detail}` : f.label }))) : null), actions: [{ label: "Mengerti", run: async (c) => c() }] });
      }
    };
    const open = data.readiness.orderingOpen;
    const readiness = h("section", { class: "a-box" }, h("h2", { text: "Kesiapan toko" }),
      h("div", { class: `a-switch ${open ? "a-switch--on" : "a-switch--off"}` },
        h("strong", { text: open ? "TERBUKA" : "TERTUTUP" }),
        h("span", { text: open ? "Pelanggan bisa memesan langsung di website." : s.ordering_enabled ? "Sakelar menyala, tetapi ada syarat yang belum terpenuhi." : "Pelanggan hanya melihat tombol Shopee dan TikTok Shop." }),
        owner ? h("button", { class: `btn btn--sm ${open || s.ordering_enabled ? "btn--ghost-dark" : "btn--primary"}`, type: "button", text: s.ordering_enabled ? "Tutup pemesanan" : "Buka pemesanan", onclick: () => toggleOrdering(!s.ordering_enabled) }) : null),
      h("p", { class: "a-muted", style: "margin-top:.7rem", text: "Toko hanya bisa dibuka setelah semua syarat wajib di bawah terpenuhi. Tidak ada harga, stok, atau kebijakan yang diisi otomatis." }),
      h("ul", { class: "a-list a-check-list", style: "margin-top:.6rem" }, checks.map((c) => h("li", {}, h("span", { class: c.ok ? "ok" : "no", "aria-hidden": "true", text: c.ok ? "✓" : "✗" }), h("span", {}, h("strong", { text: c.label }), c.required ? "" : " (disarankan)", !c.ok && c.detail ? h("span", { class: "a-muted" }, h("br"), c.detail) : null)))),
      h("p", { class: "a-muted", text: `Gateway pembayaran: ${data.gatewayConfigured ? `terhubung (${data.gatewayEnvironment})` : "belum dikonfigurasi di server. QRIS dan virtual account butuh kunci Midtrans di variabel lingkungan server, bukan di sini."}` }));

    return h("div", {},
      h("h1", { text: "Pengaturan dan kesiapan" }),
      !owner ? h("div", { class: "alert alert--info" }, icon("info"), h("p", { text: "Anda masuk sebagai staf: halaman ini hanya bisa dilihat." })) : null,
      readiness,
      h("div", { style: "height:1rem" }),
      h("section", { class: "a-box" }, h("h2", { text: "Metode pembayaran" }), methodsBox),
      GROUPS.map(([title, intro, list]) => h("section", { class: "a-box" }, h("h2", { text: title }), intro ? h("p", { class: "a-muted", text: intro }) : null, h("div", { class: "a-form a-form--2" }, list.map(makeField)))),
      h("section", { class: "a-box" }, h("h2", { text: "Persetujuan kebijakan" }),
        h("p", { class: "a-muted", text: "Halaman kebijakan menampilkan banner \"Draf\" sampai disetujui. Setujui hanya setelah isi dan teks hukum ditinjau." }),
        h("label", { class: "a-check", for: "s-policies_approved" }, policiesBox, "Saya telah meninjau dan menyetujui halaman kebijakan")),
      owner ? h("div", { class: "a-actions", style: "margin-top:1rem" }, h("button", { class: "btn btn--primary", type: "button", text: "Simpan pengaturan", onclick: saveAll }), saveMessage) : null);
  }

  /* ---------------------------------------------------------------- users and audit trail */
  async function viewUsers() {
    const { users } = await api("/api/admin/users");
    const add = () => {
      const name = input({ maxlength: 40, autocomplete: "off" });
      const pass = input({ type: "password", autocomplete: "new-password" });
      const role = select([["staff", "Staf (kelola pesanan)"], ["owner", "Pemilik (semua akses)"]], "staff");
      dialog({ title: "Tambah pengguna", body: h("div", { class: "a-form" }, field("Nama pengguna", name, "Huruf kecil, angka, titik, garis bawah, atau tanda hubung."), field("Kata sandi awal", pass, "Minimal 10 karakter. Minta pengguna menggantinya."), field("Peran", role)), actions: [
        { label: "Batal", run: async (c) => c() },
        { label: "Tambah", kind: "primary", run: async (c) => { await api("/api/admin/users", { method: "POST", body: { username: name.value, password: pass.value, role: role.value } }); c(); toast("Pengguna ditambahkan."); render(); } },
      ] });
    };
    return h("div", {},
      h("div", { class: "a-bar" }, h("h1", { text: "Pengguna" }), h("button", { class: "btn btn--primary btn--sm", type: "button", text: "Tambah pengguna", onclick: add })),
      table([
        { head: "Pengguna", cell: (u) => h("strong", { text: u.username }) }, { head: "Peran", cell: (u) => (u.role === "owner" ? "Pemilik" : "Staf") },
        { head: "Terakhir masuk", cell: (u) => fmtDate(u.last_login_at) }, { head: "Status", cell: (u) => h("span", { class: `a-badge a-badge--${u.disabled ? "bad" : "ok"}`, text: u.disabled ? "Nonaktif" : "Aktif" }) },
        { head: "", cell: (u) => (u.id === S.me.id ? h("span", { class: "a-muted", text: "Anda" }) : h("button", { class: "link-btn", type: "button", text: u.disabled ? "Aktifkan" : "Nonaktifkan", onclick: async () => {
          try { await api(`/api/admin/users/${u.id}/disable`, { method: "POST", body: { disabled: !u.disabled } }); toast("Tersimpan."); render(); } catch (e) { fail(e); }
        } })) },
      ], users));
  }

  async function viewAudit() {
    const { rows } = await api("/api/admin/audit");
    return h("div", {}, h("h1", { text: "Log aktivitas" }), h("p", { class: "a-muted", text: "200 aktivitas terakhir. Kata sandi dan token tidak pernah dicatat." }),
      table([
        { head: "Waktu", cell: (r) => fmtDate(r.at) }, { head: "Siapa", cell: (r) => r.username }, { head: "Tindakan", cell: (r) => r.action },
        { head: "Objek", cell: (r) => [r.entity, r.entity_id].filter(Boolean).join(" ") }, { head: "Rincian", cell: (r) => h("span", { class: "a-muted a-clip", text: r.detail ?? "" }) },
      ], rows, { empty: "Belum ada aktivitas." }));
  }

  /* ---------------------------------------------------------------- start */
  async function start() {
    try {
      const me = await api("/api/admin/me", { quiet401: true });
      S.me = me.user;
      S.csrf = me.csrf;
    } catch {
      showLogin(); // no session yet: the plain sign-in form, without a "session ended" notice
      return;
    }
    if (!location.hash) location.hash = "#/ringkasan";
    await render();
  }

  start();
})();

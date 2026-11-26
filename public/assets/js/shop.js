/* ==========================================================================
   KERIPIK GOYANG: shop script. Plain JavaScript, no dependencies.

   Cart, product and bundle buying, the cart drawer and toasts. The page never works out money itself: it shows what
   /api/catalog and /api/cart/quote return, and the server recomputes every price, saving, shipping fee and total again
   when the order is created. The cart in this browser holds only product codes, bundle compositions and quantities.
   Other scripts (checkout.js, order.js) reuse what is exposed on window.KG.
   ========================================================================== */
(function () {
  "use strict";

  const doc = document;
  const root = doc.documentElement;
  const KG = (window.KG = window.KG || {});
  const SVG_NS = "http://www.w3.org/2000/svg";
  const MAX_LINE_QTY = 99;

  /* ---------------------------------------------------------------- helpers */
  const $ = (selector, scope) => (scope || doc).querySelector(selector);
  const $$ = (selector, scope) => Array.from((scope || doc).querySelectorAll(selector));

  /** Builds an element. Text is always set as text (never as HTML). */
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
    svg.setAttribute("focusable", "false");
    const use = doc.createElementNS(SVG_NS, "use");
    use.setAttribute("href", `#i-${name}`);
    svg.appendChild(use);
    return svg;
  }

  const rupiah = (n) => (n === null || n === undefined ? "" : `Rp ${Math.round(n).toLocaleString("id-ID")}`);
  const plural = (n, one) => `${n} ${one}`;

  /** Storage that never throws (private windows, blocked cookies): falls back to memory. */
  const storage = (() => {
    try {
      const probe = "__kg_probe";
      localStorage.setItem(probe, "1");
      localStorage.removeItem(probe);
      return localStorage;
    } catch {
      const memory = new Map();
      return { getItem: (k) => (memory.has(k) ? memory.get(k) : null), setItem: (k, v) => void memory.set(k, String(v)), removeItem: (k) => void memory.delete(k) };
    }
  })();

  /** JSON API client. Errors carry .status, .code, .details; a dead network is .network = true. */
  async function api(path, { method = "GET", body, headers = {} } = {}) {
    let response;
    try {
      response = await fetch(path, {
        method,
        headers: { ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
        credentials: "same-origin",
      });
    } catch {
      const error = new Error("Tidak dapat terhubung ke server. Periksa koneksi internet Anda lalu coba lagi.");
      error.network = true;
      throw error;
    }
    let data = null;
    try {
      data = await response.json();
    } catch {
      /* not JSON */
    }
    if (!response.ok) {
      const error = new Error(data?.error?.message || "Terjadi kesalahan. Silakan coba lagi.");
      error.status = response.status;
      error.code = data?.error?.code;
      error.details = data?.error?.details;
      throw error;
    }
    return data;
  }

  function debounce(fn, ms) {
    let timer = 0;
    return (...args) => {
      clearTimeout(timer);
      timer = setTimeout(() => fn(...args), ms);
    };
  }

  /* ---------------------------------------------------------------- toasts */
  function toast(message, { kind = "info", actionLabel, onAction, ms = 5200 } = {}) {
    const host = $("[data-toasts]");
    if (!host) return;
    const node = h("div", { class: `toast toast--${kind}` }, h("p", { class: "toast__text", text: message }));
    const close = () => node.remove();
    if (actionLabel && onAction) {
      node.append(
        h("button", { class: "toast__action", type: "button", text: actionLabel, onclick: () => { close(); onAction(); } }),
      );
    }
    node.append(h("button", { class: "toast__close", type: "button", "aria-label": "Tutup pemberitahuan", onclick: close }, icon("close")));
    host.append(node);
    while (host.children.length > 3) host.firstElementChild.remove();
    if (ms) setTimeout(close, ms);
  }

  /* ---------------------------------------------------------------- store and catalogue */
  let storePromise = null;
  let catalogPromise = null;
  const loadStore = () => (storePromise ||= api("/api/store"));
  const loadCatalog = (fresh) => (!fresh && catalogPromise ? catalogPromise : (catalogPromise = api("/api/catalog")));

  /* ---------------------------------------------------------------- cart (identifiers and quantities only) */
  const CART_KEY = "kg_cart_v1";
  const cart = {
    items: [],
    keyOf: (i) => (i.type === "product" ? `p:${i.sku}` : `b:${i.bundle}:${i.comp}`),
    load() {
      let list = [];
      try {
        const parsed = JSON.parse(storage.getItem(CART_KEY) || "null");
        if (parsed && parsed.v === 1 && Array.isArray(parsed.items)) list = parsed.items;
      } catch {
        /* corrupt: start empty */
      }
      const merged = new Map();
      for (const raw of list) {
        const qty = Math.floor(Number(raw?.qty));
        if (!(qty >= 1)) continue;
        let item = null;
        if (raw.type === "product" && typeof raw.sku === "string" && /^[a-z0-9-]{1,60}$/.test(raw.sku)) item = { type: "product", sku: raw.sku, qty };
        else if (raw.type === "bundle" && /^[a-z0-9-]{1,40}$/.test(String(raw.bundle)) && /^[A-Za-z0-9]{1,8}$/.test(String(raw.comp))) item = { type: "bundle", bundle: raw.bundle, comp: raw.comp, qty };
        if (!item) continue;
        const key = cart.keyOf(item);
        const have = merged.get(key);
        if (have) have.qty = Math.min(MAX_LINE_QTY, have.qty + qty);
        else merged.set(key, { ...item, qty: Math.min(MAX_LINE_QTY, qty) });
      }
      cart.items = [...merged.values()];
    },
    save() {
      try {
        storage.setItem(CART_KEY, JSON.stringify({ v: 1, items: cart.items, updated: Date.now() }));
      } catch {
        /* storage full or blocked: the cart still works for this page view */
      }
      window.dispatchEvent(new CustomEvent("kg:cart"));
    },
    qtyOf: (item) => cart.items.find((i) => cart.keyOf(i) === cart.keyOf(item))?.qty ?? 0,
    add(item) {
      const key = cart.keyOf(item);
      const have = cart.items.find((i) => cart.keyOf(i) === key);
      if (have) have.qty = Math.min(MAX_LINE_QTY, have.qty + item.qty);
      else cart.items.push({ ...item, qty: Math.min(MAX_LINE_QTY, item.qty) });
      cart.save();
    },
    setQty(key, qty) {
      const have = cart.items.find((i) => cart.keyOf(i) === key);
      if (!have) return;
      if (qty < 1) cart.items = cart.items.filter((i) => i !== have);
      else have.qty = Math.min(MAX_LINE_QTY, Math.floor(qty));
      cart.save();
    },
    remove(key) {
      cart.items = cart.items.filter((i) => cart.keyOf(i) !== key);
      cart.save();
    },
    clear() {
      cart.items = [];
      cart.save();
    },
    count: () => cart.items.reduce((sum, i) => sum + i.qty, 0),
    /** What the server expects: codes and quantities only. */
    payload: () => cart.items.map((i) => (i.type === "product" ? { type: "product", sku: i.sku, qty: i.qty } : { type: "bundle", bundle: i.bundle, comp: i.comp, qty: i.qty })),
  };
  cart.load();
  window.addEventListener("storage", (event) => {
    if (event.key === CART_KEY) {
      cart.load();
      window.dispatchEvent(new CustomEvent("kg:cart"));
    }
  });

  const quote = (extra) => api("/api/cart/quote", { method: "POST", body: { items: cart.payload(), ...(extra || {}) } });

  /** Adds an item, respecting what the page knows about stock and per-order limits (the server checks again). */
  function addToCart(item, max) {
    const have = cart.qtyOf(item);
    let qty = item.qty;
    if (max !== undefined && max !== null && have + qty > max) {
      qty = Math.max(0, max - have);
      if (qty === 0) {
        toast(have > 0 ? `Keranjang sudah berisi ${have} untuk pilihan ini, itu batas stok atau batas pembelian saat ini.` : "Stok pilihan ini sedang habis.", { kind: "warn" });
        return false;
      }
      toast(`Jumlah disesuaikan menjadi ${qty} karena batas stok atau pembelian.`, { kind: "warn" });
    }
    cart.add({ ...item, qty });
    return qty;
  }

  /**
   * Re-renders `container` but keeps keyboard focus on the same control afterwards (a radio choice, or a quantity
   * button or field), so a keyboard user can keep pressing "+" while the totals refresh.
   */
  function keepFocus(container, render) {
    const active = doc.activeElement;
    let target = null;
    if (active && container.contains(active)) {
      const box = active.closest("[data-fid]");
      if (box && active.classList.contains("qty__btn")) target = { fid: box.dataset.fid, index: Array.from(box.querySelectorAll(".qty__btn")).indexOf(active) };
      else if (box && active.classList.contains("qty__input")) target = { fid: box.dataset.fid, input: true };
      else if (active.matches("input[type=radio]")) target = { name: active.name, value: active.value };
    }
    render();
    if (!target) return;
    let next = null;
    if (target.fid) {
      const box = $$("[data-fid]", container).find((b) => b.dataset.fid === target.fid);
      next = target.input ? $(".qty__input", box) : box ? $$(".qty__btn", box)[target.index] : null;
      if (next?.disabled) next = $(".qty__input", box);
    } else {
      next = $$("input[type=radio]", container).find((r) => r.name === target.name && r.value === target.value);
    }
    next?.focus({ preventScroll: true });
  }

  /* ---------------------------------------------------------------- quantity stepper */
  function stepper({ value = 1, min = 1, max = 99, label, onChange, compact = false, id }) {
    let current = value;
    const input = h("input", { class: "qty__input", type: "text", inputmode: "numeric", pattern: "[0-9]*", value: String(current), "aria-label": label, autocomplete: "off" });
    const minus = h("button", { class: "qty__btn", type: "button", "aria-label": `Kurangi ${label.toLowerCase()}` }, icon("minus"));
    const plus = h("button", { class: "qty__btn", type: "button", "aria-label": `Tambah ${label.toLowerCase()}` }, icon("plus"));
    const box = h("div", { class: `qty${compact ? " qty--compact" : ""}`, role: "group", "aria-label": label, "data-fid": id }, minus, input, plus);
    const sync = () => {
      input.value = String(current);
      minus.disabled = current <= min;
      plus.disabled = current >= max;
    };
    const set = (next, notify = true) => {
      const clamped = Math.max(min, Math.min(max, Number.isFinite(next) ? Math.floor(next) : min));
      const changed = clamped !== current;
      current = clamped;
      sync();
      if (notify && changed && onChange) onChange(current);
    };
    minus.addEventListener("click", () => set(current - 1));
    plus.addEventListener("click", () => set(current + 1));
    input.addEventListener("input", () => {
      input.value = input.value.replace(/\D/g, "").slice(0, 3);
    });
    input.addEventListener("change", () => set(input.value === "" ? min : Number(input.value)));
    input.addEventListener("keydown", (event) => {
      if (event.key === "ArrowUp") { event.preventDefault(); set(current + 1); }
      if (event.key === "ArrowDown") { event.preventDefault(); set(current - 1); }
    });
    sync();
    return { el: box, get: () => current, set, setMax(next) { max = Math.max(min, next); set(current, false); sync(); } };
  }

  /* ---------------------------------------------------------------- the cart drawer */
  const drawer = {
    root: null,
    panel: null,
    body: null,
    foot: null,
    opener: null,
    state: { status: "idle", quote: null, error: null },
    token: 0,
    init() {
      drawer.root = $("[data-cart-root]");
      if (!drawer.root) return;
      drawer.panel = $("[data-cart-panel]", drawer.root);
      drawer.body = $("[data-cart-body]", drawer.root);
      drawer.foot = $("[data-cart-foot]", drawer.root);
      $$("[data-cart-open]").forEach((button) =>
        button.addEventListener("click", () => {
          drawer.opener = button;
          drawer.open();
        }),
      );
      $$("[data-cart-close]", drawer.root).forEach((element) => element.addEventListener("click", () => drawer.close()));
      window.addEventListener("keydown", (event) => {
        if (event.key === "Escape" && drawer.isOpen()) drawer.close();
      });
      drawer.panel.addEventListener("keydown", (event) => {
        if (event.key !== "Tab") return;
        const focusable = $$("a[href], button:not([disabled]), input:not([disabled])", drawer.panel).filter((n) => n.offsetParent !== null);
        if (!focusable.length) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (event.shiftKey && doc.activeElement === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && doc.activeElement === last) { event.preventDefault(); first.focus(); }
      });
      window.addEventListener("kg:cart", () => {
        badge();
        if (drawer.isOpen()) drawer.refresh();
      });
      badge();
    },
    isOpen: () => drawer.root?.dataset.open === "true",
    open() {
      if (!drawer.root || drawer.isOpen()) return;
      drawer.root.dataset.open = "true";
      drawer.root.inert = false;
      root.style.overflow = "hidden";
      drawer.render(); // what is known now, at once
      drawer.load(); // then the server's current prices and stock
      setTimeout(() => $("[data-cart-close].icon-btn", drawer.root)?.focus(), 30);
    },
    close() {
      if (!drawer.root || !drawer.isOpen()) return;
      drawer.root.dataset.open = "false";
      drawer.root.inert = true;
      root.style.overflow = "";
      (drawer.opener || $("[data-cart-open]"))?.focus({ preventScroll: true });
    },
    refresh: null, // debounced load, set just below
    async load() {
      if (!drawer.root) return;
      if (cart.items.length === 0) {
        drawer.state = { status: "ready", quote: null, error: null };
        drawer.render();
        return;
      }
      const token = ++drawer.token;
      if (drawer.state.quote === null) {
        drawer.state.status = "loading";
        drawer.render();
      }
      try {
        const result = await quote();
        if (token !== drawer.token) return; // an older answer arriving late
        drawer.state = { status: "ready", quote: result, error: null };
      } catch (error) {
        if (token !== drawer.token) return;
        drawer.state = { status: "error", quote: drawer.state.quote, error };
      }
      drawer.render();
    },
    render() {
      keepFocus(drawer.panel, () => drawer.draw());
    },
    draw() {
      const { status, quote: q, error } = drawer.state;
      drawer.body.replaceChildren();
      drawer.foot.replaceChildren();
      drawer.foot.hidden = true;

      if (cart.items.length === 0) {
        drawer.body.append(
          h("div", { class: "cart-empty" },
            icon("cart", "icon--xl"),
            h("p", { class: "cart-empty__title", text: "Keranjang masih kosong" }),
            h("p", { text: "Pilih rasa favoritmu atau hemat dengan bundling." }),
            h("div", { class: "cart-empty__actions" },
              h("a", { class: "btn btn--primary", href: `${pageBase()}#produk`, onclick: () => drawer.close(), text: "Lihat Produk" }),
              h("a", { class: "btn btn--dark", href: `${pageBase()}#bundling`, onclick: () => drawer.close(), text: "Pilih Bundling" }),
            ),
          ),
        );
        return;
      }
      if ((status === "loading" || status === "idle") && !q) {
        drawer.body.append(h("p", { class: "cart-note", text: "Memuat keranjang..." }));
        return;
      }
      if (status === "error" && !q) {
        drawer.body.append(
          h("div", { class: "cart-note cart-note--error", role: "alert" },
            h("p", { text: error?.message || "Keranjang belum dapat dimuat." }),
            h("button", { class: "btn btn--dark btn--sm", type: "button", text: "Coba lagi", onclick: () => drawer.refresh() }),
          ),
        );
        return;
      }
      if (!q) return;

      const errors = q.issues.filter((i) => i.severity === "error" && i.code !== "ordering_closed");
      if (errors.length) {
        drawer.body.append(
          h("div", { class: "cart-note cart-note--error", role: "alert" }, h("ul", {}, errors.map((i) => h("li", { text: i.message })))),
        );
      }
      const keys = new Set();
      const list = h("ul", { class: "cart-lines" });
      for (const line of q.lines) {
        const key = line.type === "product" ? `p:${line.ref}` : `b:${line.ref}:${line.comp}`;
        keys.add(key);
        list.append(cartLine(line, key));
      }
      for (const item of cart.items) {
        const key = cart.keyOf(item);
        if (keys.has(key)) continue;
        // In the cart but no longer sold (disabled product, withdrawn composition): let the shopper remove it.
        list.append(
          h("li", { class: "cart-line cart-line--gone" },
            h("div", { class: "cart-line__main" },
              h("p", { class: "cart-line__name", text: item.type === "product" ? "Produk tidak tersedia" : "Bundling tidak tersedia" }),
              h("p", { class: "cart-line__variant", text: "Pilihan ini sudah tidak dijual. Hapus dari keranjang untuk melanjutkan." }),
            ),
            h("button", { class: "link-btn", type: "button", onclick: () => cart.remove(key) }, icon("trash", "icon--sm"), " Hapus"),
          ),
        );
      }
      drawer.body.append(list);

      drawer.foot.hidden = false;
      const rows = h("dl", { class: "totals" });
      const row = (label, value, cls) => rows.append(h("div", { class: `totals__row${cls ? ` ${cls}` : ""}` }, h("dt", { text: label }), h("dd", { text: value })));
      if (q.subtotal !== null) {
        if (q.bundleSavings > 0) row("Harga normal", rupiah(q.regularSubtotal), "is-muted");
        if (q.bundleSavings > 0) row("Hemat bundling", `- ${rupiah(q.bundleSavings)}`, "is-save");
        row("Subtotal", rupiah(q.subtotal), "is-strong");
      } else {
        row("Subtotal", "Menunggu harga", "is-muted");
      }
      const blocked = errors.length > 0 || q.lines.length === 0 || q.subtotal === null;
      drawer.foot.append(
        rows,
        h("p", { class: "cart__hint", text: "Ongkos kirim dan kode diskon dihitung di halaman checkout." }),
        h("a", { class: `btn btn--primary btn--lg btn--block${blocked ? " is-disabled" : ""}`, href: "/checkout/", "aria-disabled": blocked ? "true" : null, onclick: (event) => { if (blocked) event.preventDefault(); } }, "Checkout", icon("arrow-right")),
        h("button", { class: "link-btn link-btn--center", type: "button", text: "Lanjut belanja", onclick: () => drawer.close() }),
        h("p", { class: "cart__secure" }, icon("lock", "icon--sm"), " Pembayaran aman, harga dihitung ulang oleh server."),
      );
      if (status === "error") drawer.body.append(h("p", { class: "cart-note cart-note--error", role: "alert", text: "Harga terbaru belum dapat dimuat. Yang tampil mungkin sudah berubah." }));
    },
  };

  drawer.refresh = debounce(() => drawer.load(), 120);

  function pageBase() {
    return location.pathname === "/" ? "" : "/";
  }

  function packThumb(sku) {
    const file = sku === "pedas-nampol" ? "pack-pedas-nampol" : sku === "manis-ngegas" ? "pack-manis-ngegas" : null;
    return file ? h("img", { class: "thumb", src: `/assets/img/${file}.webp`, alt: "", width: "44", height: "64", loading: "lazy", decoding: "async" }) : null;
  }

  function cartLine(line, key) {
    const media = h("div", { class: "cart-line__media", "aria-hidden": "true" });
    if (line.type === "product") media.append(packThumb(line.ref));
    else for (const part of line.composition || []) media.append(packThumb(part.sku));
    const unit = h("p", { class: "cart-line__unit" });
    if (line.type === "bundle" && line.regularUnitPrice > line.unitPrice) unit.append(h("s", { text: rupiah(line.regularUnitPrice) }), " ", h("strong", { text: rupiah(line.unitPrice) }), " per bundling");
    else unit.append(h("strong", { text: rupiah(line.unitPrice) }), line.type === "product" ? " per pack" : " per bundling");
    const qty = stepper({
      value: line.qty,
      min: 1,
      max: MAX_LINE_QTY,
      label: `Jumlah ${line.label}${line.type === "bundle" ? ` ${line.detail}` : ""}`,
      compact: true,
      id: key,
      onChange: (value) => cart.setQty(key, value),
    });
    return h("li", { class: "cart-line" },
      media,
      h("div", { class: "cart-line__main" },
        h("p", { class: "cart-line__name", text: line.label }),
        h("p", { class: "cart-line__variant", text: line.detail }),
        unit,
      ),
      h("div", { class: "cart-line__side" },
        qty.el,
        h("p", { class: "cart-line__total", text: rupiah(line.lineTotal) }),
        h("button", { class: "link-btn", type: "button", "aria-label": `Hapus ${line.label}${line.type === "bundle" ? ` ${line.detail}` : ""} dari keranjang`, onclick: () => cart.remove(key) }, icon("trash", "icon--sm"), " Hapus"),
      ),
    );
  }

  function badge() {
    const count = cart.count();
    $$("[data-cart-count]").forEach((node) => {
      node.textContent = count > 99 ? "99+" : String(count);
      node.hidden = count === 0;
    });
    $$("[data-cart-open]").forEach((button) => button.setAttribute("aria-label", count ? `Buka keranjang belanja, ${count} item` : "Buka keranjang belanja"));
  }

  /* ---------------------------------------------------------------- product buy boxes */
  const stockLabel = { in: "Tersedia", low: "Stok terbatas", out: "Stok habis" };

  function priceBlock(now, was, savings) {
    return h("p", { class: "price" },
      was ? h("s", { class: "price__was", text: rupiah(was) }) : null,
      h("span", { class: "price__now", text: rupiah(now) }),
      savings > 0 ? h("span", { class: "price__save", text: `Hemat ${rupiah(savings)}` }) : null,
    );
  }

  function stockChip(level) {
    return h("p", { class: `stock stock--${level}` }, h("span", { class: "stock__dot", "aria-hidden": "true" }), stockLabel[level]);
  }

  function renderProductPanel(host, product, store) {
    const sellable = product.price !== null && product.stock !== "out" && product.maxQty > 0;
    const subtotal = h("strong", { text: rupiah(product.price) });
    const qty = stepper({
      value: 1,
      min: 1,
      max: Math.max(1, product.maxQty),
      label: `Jumlah ${product.name}`,
      onChange: (value) => (subtotal.textContent = rupiah(product.price * value)),
    });
    const add = () => addToCart({ type: "product", sku: product.sku, qty: qty.get() }, product.maxQty);
    const addButton = h("button", { class: "btn btn--primary btn--lg", type: "button", disabled: !sellable, onclick: () => {
      const added = add();
      if (added) toast(`${added} ${product.name} masuk keranjang.`, { kind: "ok", actionLabel: "Lihat Keranjang", onAction: () => { drawer.opener = $("[data-cart-open]"); drawer.open(); } });
    } }, icon("cart"), sellable ? "Tambah ke Keranjang" : product.price === null ? "Harga segera diumumkan" : "Stok habis");
    const buyNow = h("button", { class: "btn btn--dark btn--lg", type: "button", disabled: !sellable, onclick: () => { if (add() !== false) location.assign("/checkout/"); } }, "Beli Sekarang");
    host.replaceChildren(
      h("div", { class: "buybox" },
        h("div", { class: "buybox__top" },
          product.price !== null ? h("p", { class: "price" }, h("span", { class: "price__now", text: rupiah(product.price) }), h("span", { class: "price__unit", text: ` / pack ${product.weightG} g` })) : h("p", { class: "price price--tbd", text: "Harga segera diumumkan" }),
          stockChip(product.stock),
        ),
        h("div", { class: "buybox__row" },
          qty.el,
          product.price !== null ? h("p", { class: "buybox__subtotal" }, "Subtotal ", subtotal) : null,
        ),
        h("div", { class: "buybox__actions" }, addButton, buyNow),
        h("p", { class: "buybox__alt" }, "Atau beli lewat ",
          h("a", { href: store.links.shopee, target: "_blank", rel: "noopener noreferrer" }, "Shopee", h("span", { class: "sr-only", text: " (buka di tab baru)" })), " · ",
          h("a", { href: store.links.tiktokShop, target: "_blank", rel: "noopener noreferrer" }, "TikTok Shop", h("span", { class: "sr-only", text: " (buka di tab baru)" })),
        ),
      ),
    );
  }

  /* ---------------------------------------------------------------- bundle cards */
  function mixPreview(items) {
    const wrap = h("span", { class: "mix", "aria-hidden": "true" });
    items.forEach((item, index) => {
      if (index > 0) wrap.append(h("i", { text: "+" }));
      wrap.append(h("span", { class: `mix__item mix__item--${item.sku === "pedas-nampol" ? "pedas" : "manis"}` }, packThumb(item.sku), h("b", { text: `×${item.qty}` })));
    });
    return wrap;
  }

  const compText = (items) => items.map((i) => `${i.qty} ${i.name}`).join(" + ");

  function renderBundleCard(bundle, open) {
    const card = h("article", { class: "bundle-card", "aria-labelledby": `bundle-${bundle.code}-title`, "data-bundle": bundle.code });
    const comps = bundle.compositions;
    const first = comps.find((c) => c.stock !== "out") || comps[0];
    let selected = first;
    const priceHost = h("div", { class: "bundle-card__price", "aria-live": "polite" });
    const actionHost = h("div", { class: "bundle-card__actions" });
    const stockHost = h("div", { class: "bundle-card__stock" });
    const qty = stepper({ value: 1, min: 1, max: Math.max(1, selected.maxQty), label: `Jumlah ${bundle.name}` });

    function update() {
      const sellable = open && selected.price !== null && selected.stock !== "out" && selected.maxQty > 0;
      qty.setMax(Math.max(1, selected.maxQty));
      priceHost.replaceChildren(
        open
          ? selected.price !== null
            ? priceBlock(selected.price, selected.savings > 0 ? selected.regularPrice : null, selected.savings)
            : h("p", { class: "price price--tbd", text: "Harga bundling segera diumumkan" })
          : h("p", { class: "price price--tbd", text: "Segera hadir" }),
      );
      stockHost.replaceChildren(open ? stockChip(selected.stock) : "");
      actionHost.replaceChildren();
      if (open) {
        const add = () => addToCart({ type: "bundle", bundle: bundle.code, comp: selected.id, qty: qty.get() }, selected.maxQty);
        actionHost.append(
          h("button", { class: "btn btn--primary btn--lg", type: "button", disabled: !sellable, onclick: () => {
            const added = add();
            if (added) toast(`${bundle.name} (${compText(selected.items)}) masuk keranjang.`, { kind: "ok", actionLabel: "Lihat Keranjang", onAction: () => { drawer.opener = $("[data-cart-open]"); drawer.open(); } });
          } }, icon("cart"), sellable ? "Tambah ke Keranjang" : selected.price === null ? "Harga segera diumumkan" : "Stok habis"),
          h("button", { class: "btn btn--dark btn--lg", type: "button", disabled: !sellable, onclick: () => { if (add() !== false) location.assign("/checkout/"); } }, "Beli Sekarang"),
        );
      }
    }

    const head = h("header", { class: "bundle-card__head" },
      h("p", { class: "tag", text: `${bundle.totalPacks} pack` }),
      h("h3", { id: `bundle-${bundle.code}-title`, text: bundle.name }),
      h("p", { class: "bundle-card__desc", text: bundle.description }),
    );
    card.append(head);

    if (comps.length === 1) {
      card.append(h("div", { class: "bundle-card__fixed" }, h("p", { class: "bundle-card__label", text: "Isi bundling (tetap)" }), mixPreview(comps[0].items), h("p", { class: "bundle-card__comp", text: compText(comps[0].items) })));
    } else {
      const name = `komposisi-${bundle.code}`;
      const group = h("fieldset", { class: "comp-group" }, h("legend", { text: "Pilih komposisi" }));
      comps.forEach((comp) => {
        const input = h("input", { type: "radio", name, value: comp.id, class: "comp__input", checked: comp === selected });
        input.addEventListener("change", () => {
          selected = comp;
          update();
        });
        group.append(
          h("label", { class: "comp" }, input,
            h("span", { class: "comp__body" },
              mixPreview(comp.items),
              h("span", { class: "comp__text" }, h("strong", { text: `Pilihan ${comp.id}` }), h("span", { text: compText(comp.items) })),
              open && comp.price !== null ? h("span", { class: "comp__price", text: rupiah(comp.price) }) : null,
            ),
          ),
        );
      });
      card.append(group);
    }
    card.append(priceHost, stockHost, h("div", { class: "bundle-card__buy" }, open ? qty.el : null, actionHost));
    update();
    return card;
  }

  /* ---------------------------------------------------------------- page wiring */
  async function mountCatalog(store) {
    const open = store.orderingOpen;
    const catalog = await loadCatalog(true);
    $$("[data-buy-panel]").forEach((host) => {
      const product = catalog.products.find((p) => p.sku === host.dataset.buyPanel);
      if (!open || !product) {
        host.replaceChildren();
        return;
      }
      renderProductPanel(host, product, store);
    });
    const bundlesHost = $("[data-bundles]");
    if (bundlesHost) {
      bundlesHost.replaceChildren(...catalog.bundles.map((bundle) => renderBundleCard(bundle, open)));
      bundlesHost.hidden = catalog.bundles.length === 0;
    }
    KG.catalog = catalog;
  }

  async function start() {
    drawer.init();
    badge();
    let store;
    try {
      store = await loadStore();
    } catch {
      return; // the page still works as a brochure with the marketplace links
    }
    KG.store = store;
    root.dataset.shopLive = store.orderingOpen ? "open" : "closed";
    // Cart-related wiring is only needed when ordering is open (the server decides, not this file).
    if (store.orderingOpen && $$("[data-buy-panel], [data-bundles]").length) {
      try {
        await mountCatalog(store);
      } catch (error) {
        toast("Daftar produk belum dapat dimuat. Muat ulang halaman, atau pesan lewat Shopee atau TikTok Shop.", { kind: "warn", ms: 9000 });
      }
    } else if ($("[data-bundles]")) {
      try {
        await mountCatalog(store);
      } catch {
        /* the "coming soon" text in the page is enough */
      }
    }
    // A shopper who leaves the tab open sees fresh stock and prices when they come back.
    doc.addEventListener("visibilitychange", () => {
      if (doc.visibilityState === "visible" && store.orderingOpen && $$("[data-buy-panel], [data-bundles]").length) mountCatalog(store).catch(() => {});
    });
  }

  Object.assign(KG, { $, $$, h, icon, rupiah, api, storage, debounce, toast, cart, quote, stepper, keepFocus, plural, loadStore, loadCatalog, drawer, addToCart });
  KG.ready = new Promise((resolve) => {
    if (doc.readyState === "loading") doc.addEventListener("DOMContentLoaded", () => start().then(resolve, resolve));
    else start().then(resolve, resolve);
  });
})();

/* ==========================================================================
   KERIPIK GOYANG: checkout page. Plain JavaScript, no dependencies. Needs shop.js (window.KG).

   The page collects the details and shows what the SERVER says: shipping options, payment methods, discounts and the
   total all come from /api/cart/quote, and the order is created by /api/orders, where the server validates everything
   again and recomputes every amount. Nothing typed or computed here can change a price.
   ========================================================================== */
(function () {
  "use strict";

  const KG = window.KG;
  const host = document.querySelector("[data-checkout]");
  if (!KG || !host) return;
  const { $, h, icon, rupiah, api, toast, cart, debounce } = KG;

  const DRAFT_KEY = "kg_checkout_draft_v1";
  const IDEM_KEY = "kg_checkout_idem_v1";
  const ORDERS_KEY = "kg_orders_v1";

  const FIELD_OF = {
    "customer.name": "name", "customer.phone": "phone", "customer.email": "email", "address.line": "line", "address.province": "province",
    "address.city": "city", "address.district": "district", "address.village": "village", "address.postalCode": "postalCode", "address.notes": "notes",
    shippingRateId: "shipping", paymentMethod: "payment", discountCode: "code", consent: "consent",
  };

  const state = {
    store: null,
    quote: null,
    quoteError: null,
    values: { name: "", phone: "", email: "", line: "", province: "", city: "", district: "", village: "", postalCode: "", notes: "", consent: false },
    shippingId: null,
    method: null,
    codeInput: "",
    code: "",
    busy: false,
  };
  const fields = {};
  let refs = {};
  let quoteToken = 0;
  let reQuotedForShipping = false;

  /* ------------------------------------------------------------ draft (this tab only, never the consent) */
  const session = (() => {
    try {
      sessionStorage.setItem("__kg", "1");
      sessionStorage.removeItem("__kg");
      return sessionStorage;
    } catch {
      const memory = new Map();
      return { getItem: (k) => memory.get(k) ?? null, setItem: (k, v) => void memory.set(k, String(v)), removeItem: (k) => void memory.delete(k) };
    }
  })();
  function loadDraft() {
    try {
      const saved = JSON.parse(session.getItem(DRAFT_KEY) || "null");
      if (saved && typeof saved === "object") {
        for (const key of Object.keys(state.values)) if (key !== "consent" && typeof saved.values?.[key] === "string") state.values[key] = saved.values[key];
        if (Number.isInteger(saved.shippingId)) state.shippingId = saved.shippingId;
        if (typeof saved.method === "string") state.method = saved.method;
        if (typeof saved.code === "string") {
          state.code = saved.code;
          state.codeInput = saved.code;
        }
      }
    } catch {
      /* ignore a damaged draft */
    }
  }
  const saveDraft = debounce(() => {
    const { consent, ...values } = state.values;
    session.setItem(DRAFT_KEY, JSON.stringify({ values, shippingId: state.shippingId, method: state.method, code: state.code }));
  }, 300);

  /* ------------------------------------------------------------ validation (mirrors the server; the server decides) */
  const normalizePhone = (raw) => {
    let digits = String(raw).replace(/[^\d+]/g, "");
    if (digits.startsWith("+")) digits = digits.slice(1);
    if (digits.includes("+")) return null;
    if (digits.startsWith("0")) digits = `62${digits.slice(1)}`;
    else if (digits.startsWith("8")) digits = `62${digits}`;
    return /^628\d{7,12}$/.test(digits) ? digits : null;
  };
  const RULES = {
    name: (v) => (v.trim().length < 2 ? "Nama lengkap wajib diisi (minimal 2 huruf)." : v.trim().length > 80 ? "Nama terlalu panjang (maksimal 80 karakter)." : ""),
    phone: (v) => (!v.trim() ? "Nomor WhatsApp wajib diisi." : normalizePhone(v) ? "" : "Nomor WhatsApp tidak valid. Contoh: 0812 3456 7890."),
    email: (v) => (v.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v.trim()) ? "Format e-mail tidak valid." : ""),
    line: (v) => (v.trim().length < 8 ? "Alamat lengkap wajib diisi (jalan, nomor, RT/RW), minimal 8 karakter." : v.trim().length > 200 ? "Alamat terlalu panjang (maksimal 200 karakter)." : ""),
    province: (v) => (v ? "" : "Pilih provinsi."),
    city: (v) => (v.trim() ? "" : "Kota atau kabupaten wajib diisi."),
    district: (v) => (v.trim() ? "" : "Kecamatan wajib diisi."),
    postalCode: (v) => (/^\d{5}$/.test(v.trim()) ? "" : "Kode pos harus 5 angka."),
  };

  function setError(name, message) {
    const f = fields[name];
    if (f) {
      f.error.textContent = message || "";
      f.input.setAttribute("aria-invalid", message ? "true" : "false");
    } else if (refs[`${name}Error`]) {
      refs[`${name}Error`].textContent = message || "";
    }
  }

  function validate() {
    const problems = [];
    for (const [name, rule] of Object.entries(RULES)) {
      const message = rule(state.values[name]);
      setError(name, message);
      if (message) problems.push({ name, message });
    }
    const shipping = state.quote?.shipping?.selected ? "" : "Pilih pengiriman.";
    setError("shipping", shipping);
    if (shipping) problems.push({ name: "shipping", message: shipping });
    const payment = state.method ? "" : "Pilih metode pembayaran.";
    setError("payment", payment);
    if (payment) problems.push({ name: "payment", message: payment });
    const consent = state.values.consent ? "" : "Centang persetujuan untuk melanjutkan.";
    setError("consent", consent);
    if (consent) problems.push({ name: "consent", message: consent });
    return problems;
  }

  function showSummary(problems, extra) {
    refs.alert.replaceChildren();
    if (!problems.length && !extra) return;
    const list = h("ul", {}, problems.map((p) => h("li", {}, h("a", { href: `#${p.name === "shipping" ? "shipping-card" : p.name === "payment" ? "payment-card" : p.name === "consent" ? "f-consent" : `f-${p.name}`}`, onclick: (event) => { event.preventDefault(); focusProblem(p.name); }, text: p.message }))));
    refs.alert.append(
      h("div", { class: "alert alert--error", role: "alert" }, icon("alert"),
        h("div", {}, extra ? h("p", { text: extra }) : h("p", { text: "Mohon periksa kembali isian berikut:" }), problems.length ? list : null)),
    );
  }

  function focusProblem(name) {
    const target = fields[name]?.input || (name === "shipping" ? $("#shipping-card input, #shipping-card") : name === "payment" ? $("#payment-card input, #payment-card") : name === "consent" ? $("#f-consent") : null);
    target?.scrollIntoView({ block: "center", behavior: "smooth" });
    setTimeout(() => target?.focus({ preventScroll: true }), 250);
  }

  /* ------------------------------------------------------------ quote */
  function quoteExtras() {
    return {
      destination: state.values.province ? { province: state.values.province, city: state.values.city.trim() } : null,
      shippingRateId: state.shippingId,
      discountCode: state.code || undefined,
    };
  }

  const requote = debounce(async () => {
    const token = ++quoteToken;
    refs.summaryBusy.hidden = false;
    try {
      const result = await KG.quote(quoteExtras());
      if (token !== quoteToken) return;
      state.quote = result;
      state.quoteError = null;
      const options = result.shipping.options;
      // Keep the shopper's choice if it still applies; otherwise take the cheapest option and ask again once for totals.
      if (options.length && !options.some((o) => o.id === state.shippingId)) {
        state.shippingId = options[0].id;
        if (!reQuotedForShipping) {
          reQuotedForShipping = true;
          return requote();
        }
      }
      if (!options.length) state.shippingId = null;
      reQuotedForShipping = false;
      const usable = result.paymentMethods.filter((m) => m.usable);
      if (!usable.some((m) => m.id === state.method)) state.method = usable[0]?.id ?? null;
    } catch (error) {
      if (token !== quoteToken) return;
      state.quoteError = error;
    }
    refs.summaryBusy.hidden = true;
    renderDynamic();
    saveDraft();
  }, 220);

  /* ------------------------------------------------------------ building the page once */
  function field(name, { label, type = "text", autocomplete, inputmode, hint, optional, maxlength, rows, full, placeholder }) {
    const id = `f-${name}`;
    const common = { class: "field__input", id, name, autocomplete, maxlength, placeholder, "aria-describedby": `${hint ? `${id}-hint ` : ""}${id}-error` };
    const input = type === "textarea" ? h("textarea", { ...common, rows: rows || 3 }) : h("input", { ...common, type, inputmode });
    input.value = state.values[name] ?? "";
    const error = h("p", { class: "field__error", id: `${id}-error` });
    input.addEventListener("input", () => {
      state.values[name] = input.value;
      if (error.textContent) setError(name, RULES[name]?.(input.value) || "");
      saveDraft();
      if (name === "city") requote();
    });
    input.addEventListener("blur", () => RULES[name] && input.value !== "" && setError(name, RULES[name](input.value)));
    fields[name] = { input, error };
    return h("div", { class: `field${full ? " field--full" : ""}` },
      h("label", { class: "field__label", for: id }, label, optional ? h("small", { text: " (opsional)" }) : null),
      input,
      hint ? h("p", { class: "field__hint", id: `${id}-hint`, text: hint }) : null,
      error,
    );
  }

  function provinceField() {
    const id = "f-province";
    const select = h("select", { class: "field__input", id, name: "province", autocomplete: "address-level1", "aria-describedby": `${id}-error` },
      h("option", { value: "", text: "Pilih provinsi" }),
      state.store.provinces.map((p) => h("option", { value: p, text: p })),
    );
    select.value = state.values.province;
    const error = h("p", { class: "field__error", id: `${id}-error` });
    select.addEventListener("change", () => {
      state.values.province = select.value;
      setError("province", RULES.province(select.value));
      saveDraft();
      requote();
    });
    fields.province = { input: select, error };
    return h("div", { class: "field" }, h("label", { class: "field__label", for: id, text: "Provinsi" }), select, error);
  }

  function build() {
    const left = h("div", { class: "co__main" });
    refs.alert = h("div", { "aria-live": "assertive" });
    refs.shippingHost = h("div", { id: "shipping-card-body" });
    refs.paymentHost = h("div", { id: "payment-card-body" });
    refs.shippingError = h("p", { class: "field__error" });
    refs.paymentError = h("p", { class: "field__error" });
    refs.codeMessage = h("div", { "aria-live": "polite" });
    refs.consentError = h("p", { class: "field__error", id: "f-consent-error" });
    refs.summaryHost = h("div", {});
    refs.summaryBusy = h("p", { class: "panel__hint", hidden: true }, h("span", { class: "spinner", "aria-hidden": "true" }), " Memperbarui total...");

    left.append(
      h("section", { class: "panel", "aria-labelledby": "t-contact" },
        h("h2", { class: "panel__title", id: "t-contact" }, h("span", { class: "panel__num", text: "1" }), "Data pemesan"),
        h("div", { class: "field-grid" },
          field("name", { label: "Nama lengkap", autocomplete: "name", maxlength: 80 }),
          h("div", { class: "field-grid field-grid--2" },
            field("phone", { label: "Nomor WhatsApp", type: "tel", autocomplete: "tel", inputmode: "tel", hint: "Dipakai untuk menghubungi Anda soal pesanan, dan untuk mengecek pesanan.", maxlength: 24 }),
            field("email", { label: "E-mail", type: "email", autocomplete: "email", inputmode: "email", optional: true, maxlength: 254 }),
          ),
        ),
      ),
      h("section", { class: "panel", "aria-labelledby": "t-address" },
        h("h2", { class: "panel__title", id: "t-address" }, h("span", { class: "panel__num", text: "2" }), "Alamat pengiriman"),
        h("div", { class: "field-grid" },
          field("line", { label: "Alamat lengkap", type: "textarea", autocomplete: "street-address", hint: "Nama jalan, nomor rumah, RT/RW, patokan.", maxlength: 200, rows: 3 }),
          h("div", { class: "field-grid field-grid--2" },
            provinceField(),
            field("city", { label: "Kota / Kabupaten", autocomplete: "address-level2", maxlength: 80 }),
            field("district", { label: "Kecamatan", maxlength: 80 }),
            field("village", { label: "Kelurahan / Desa", optional: true, maxlength: 80 }),
            field("postalCode", { label: "Kode pos", autocomplete: "postal-code", inputmode: "numeric", maxlength: 5 }),
          ),
          field("notes", { label: "Catatan untuk kurir", optional: true, maxlength: 200, hint: "Misalnya: titip ke satpam." }),
        ),
      ),
      h("section", { class: "panel", id: "shipping-card", "aria-labelledby": "t-ship", tabindex: "-1" },
        h("h2", { class: "panel__title", id: "t-ship" }, h("span", { class: "panel__num", text: "3" }), "Pengiriman"),
        refs.shippingHost, refs.shippingError,
      ),
      h("section", { class: "panel", id: "payment-card", "aria-labelledby": "t-pay", tabindex: "-1" },
        h("h2", { class: "panel__title", id: "t-pay" }, h("span", { class: "panel__num", text: "4" }), "Metode pembayaran"),
        refs.paymentHost, refs.paymentError,
      ),
      h("section", { class: "panel", "aria-labelledby": "t-code" },
        h("h2", { class: "panel__title", id: "t-code" }, h("span", { class: "panel__num", text: "5" }), "Kode diskon ", h("small", { class: "panel__hint", text: "(opsional)" })),
        buildCodeForm(),
      ),
    );

    const honeypot = h("div", { class: "hp", "aria-hidden": "true" }, h("label", {}, "Jangan diisi ", h("input", { type: "text", name: "website", tabindex: "-1", autocomplete: "off" })));
    refs.honeypot = $("input", honeypot);
    const consent = h("input", { type: "checkbox", id: "f-consent", name: "consent", "aria-describedby": "f-consent-error" });
    consent.addEventListener("change", () => {
      state.values.consent = consent.checked;
      if (consent.checked) setError("consent", "");
    });
    refs.consent = consent;
    refs.submit = h("button", { class: "btn btn--primary btn--lg btn--block", type: "submit" }, "Lanjutkan Pembayaran", icon("arrow-right"));

    const form = h("form", { class: "co", novalidate: "", onsubmit: (event) => { event.preventDefault(); onSubmit(); } },
      left,
      h("aside", { class: "co__aside", "aria-label": "Ringkasan pesanan" },
        h("section", { class: "panel summary", "aria-labelledby": "t-sum" },
          h("h2", { class: "panel__title", id: "t-sum", text: "Ringkasan pesanan" }),
          refs.summaryBusy,
          refs.summaryHost,
          h("div", { class: "pay-bar" },
            h("label", { class: "check" }, consent, h("span", {}, "Saya telah memeriksa pesanan dan menyetujui ", h("a", { href: "/kebijakan/privasi", target: "_blank", rel: "noopener noreferrer", text: "Kebijakan Privasi" }), " serta ", h("a", { href: "/kebijakan/syarat-ketentuan", target: "_blank", rel: "noopener noreferrer", text: "Syarat & Ketentuan" }), ".")),
            refs.consentError,
            honeypot,
            refs.alert,
            refs.submit,
            h("p", { class: "pay-bar__note" }, icon("lock", "icon--sm"), " Pembayaran diproses lewat penyedia berlisensi. Kami tidak menyimpan data kartu atau PIN."),
          ),
        ),
        h("section", { class: "panel", "aria-labelledby": "t-help" },
          h("h2", { class: "panel__title", id: "t-help", text: "Butuh bantuan?" }),
          h("p", { class: "panel__hint", text: "Tanya soal produk, pengiriman atau pembayaran lewat WhatsApp resmi Keripik Goyang." }),
          h("div", { class: "inline-actions" },
            h("a", { class: "btn btn--wa btn--sm", href: state.store.whatsapp.general, target: "_blank", rel: "noopener noreferrer" }, icon("whatsapp", "icon--fill"), "Chat WhatsApp", h("span", { class: "sr-only", text: " (buka di tab baru)" })),
            h("a", { class: "link-btn", href: state.store.whatsapp.website, target: "_blank", rel: "noopener noreferrer", text: "Ada masalah dengan website?" }),
          ),
        ),
      ),
    );
    host.replaceChildren(form);
    refs.form = form;
  }

  function buildCodeForm() {
    const input = h("input", { class: "field__input", id: "f-code", name: "code", type: "text", autocomplete: "off", maxlength: 30, "aria-describedby": "code-msg", placeholder: "Masukkan kode" });
    input.value = state.codeInput;
    input.addEventListener("input", () => {
      state.codeInput = input.value;
    });
    const apply = () => {
      state.code = state.codeInput.trim();
      saveDraft();
      requote();
    };
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        apply();
      }
    });
    refs.codeMessage.id = "code-msg";
    return h("div", {}, h("div", { class: "copy-row" }, input, h("button", { class: "btn btn--dark btn--sm", type: "button", text: "Terapkan", onclick: apply })), refs.codeMessage);
  }

  /* ------------------------------------------------------------ the parts that change with every quote */
  function renderDynamic() {
    const q = state.quote;
    KG.keepFocus(refs.shippingHost, () => renderShipping(q));
    KG.keepFocus(refs.paymentHost, () => renderPayment(q));
    renderCode(q);
    KG.keepFocus(refs.summaryHost, () => renderSummary(q));
    refs.submit.disabled = state.busy;
  }

  function renderShipping(q) {
    refs.shippingHost.replaceChildren();
    if (!q) return;
    if (!state.values.province) {
      refs.shippingHost.append(h("p", { class: "panel__hint", text: "Pilih provinsi dan isi kota pada alamat untuk melihat pilihan pengiriman." }));
      return;
    }
    const options = q.shipping.options;
    if (!options.length) {
      refs.shippingHost.append(
        h("div", { class: "alert alert--warn" }, icon("alert"),
          h("div", {}, h("p", { text: "Belum ada tarif pengiriman ke tujuan ini." }),
            h("p", {}, "Silakan ", h("a", { href: state.store.whatsapp.general, target: "_blank", rel: "noopener noreferrer", text: "tanya kami lewat WhatsApp" }), " untuk pengiriman ke alamat Anda."))),
      );
      return;
    }
    const group = h("fieldset", { class: "opts" }, h("legend", { text: "Pilih pengiriman" }));
    for (const option of options) {
      const input = h("input", { class: "opt__input", type: "radio", name: "shipping", value: String(option.id), checked: option.id === state.shippingId });
      input.addEventListener("change", () => {
        state.shippingId = option.id;
        setError("shipping", "");
        saveDraft();
        requote();
      });
      group.append(
        h("label", { class: "opt" }, input,
          h("span", { class: "opt__body" },
            h("span", { class: "opt__radio", "aria-hidden": "true" }),
            h("span", { class: "opt__name", text: option.label }),
            h("span", { class: "opt__meta", text: option.eta ? `Estimasi ${option.eta}` : "Estimasi menyusul" }),
            h("span", { class: "opt__price" }, option.free ? [h("s", { text: rupiah(option.regularFee) }), " Gratis"] : rupiah(option.fee)),
          ),
        ),
      );
    }
    refs.shippingHost.append(group);
    const min = q.shipping.freeShippingMin;
    if (min && q.subtotal !== null && q.subtotal < min) refs.shippingHost.append(h("p", { class: "panel__hint", text: `Belanja ${rupiah(min - q.subtotal)} lagi untuk gratis ongkir.` }));
    refs.shippingHost.append(h("p", { class: "panel__hint", text: "Tarif ditetapkan toko. Estimasi waktu bergantung pada kurir." }));
  }

  function renderPayment(q) {
    refs.paymentHost.replaceChildren();
    if (!q) return;
    const methods = q.paymentMethods;
    if (!methods.length) {
      refs.paymentHost.append(h("div", { class: "alert alert--warn" }, icon("alert"), h("p", { text: "Belum ada metode pembayaran yang tersedia. Silakan hubungi kami lewat WhatsApp." })));
      return;
    }
    const group = h("fieldset", { class: "opts" }, h("legend", { text: "Pilih metode pembayaran" }));
    for (const method of methods) {
      const input = h("input", { class: "opt__input", type: "radio", name: "payment", value: method.id, checked: method.id === state.method, disabled: !method.usable });
      input.addEventListener("change", () => {
        state.method = method.id;
        setError("payment", "");
        saveDraft();
      });
      group.append(
        h("label", { class: "opt" }, input,
          h("span", { class: "opt__body" },
            h("span", { class: "opt__radio", "aria-hidden": "true" }),
            h("span", { class: "opt__name", text: method.label }),
            h("span", { class: "opt__meta", text: method.usable ? method.hint : method.reason }),
            h("span", { class: "opt__price" }, icon(method.kind === "qr" ? "qr" : method.kind === "manual" ? "bank" : "bank", "icon--sm")),
          ),
        ),
      );
    }
    refs.paymentHost.append(group, h("p", { class: "panel__hint", text: "Petunjuk pembayaran muncul di halaman pesanan setelah pesanan dibuat." }));
  }

  function renderCode(q) {
    refs.codeMessage.replaceChildren();
    if (!state.code) return;
    if (!q?.discount) return;
    if (q.discount.ok) refs.codeMessage.append(h("div", { class: "alert alert--ok" }, icon("check-circle"), h("p", { text: `Kode ${q.discount.code} dipakai${q.discount.description ? `: ${q.discount.description}` : ""}.` })));
    else refs.codeMessage.append(h("div", { class: "alert alert--warn" }, icon("alert"), h("p", { text: q.discount.reason })));
  }

  function renderSummary(q) {
    refs.summaryHost.replaceChildren();
    if (state.quoteError && !q) {
      refs.summaryHost.append(h("div", { class: "alert alert--error", role: "alert" }, icon("alert"), h("div", {}, h("p", { text: state.quoteError.message }), h("button", { class: "btn btn--dark btn--sm", type: "button", text: "Coba lagi", onclick: () => requote() }))));
      return;
    }
    if (!q) return;
    const errors = q.issues.filter((i) => i.severity === "error" && i.code !== "ordering_closed");
    if (errors.length) refs.summaryHost.append(h("div", { class: "alert alert--error", role: "alert" }, icon("alert"), h("ul", {}, errors.map((i) => h("li", { text: i.message })))));

    const lines = h("ul", { class: "sum-lines" });
    const present = new Set();
    for (const line of q.lines) {
      const key = line.type === "product" ? `p:${line.ref}` : `b:${line.ref}:${line.comp}`;
      present.add(key);
      const media = h("div", { class: "sum-line__media", "aria-hidden": "true" });
      for (const part of line.type === "product" ? [{ sku: line.ref }] : line.composition) media.append(h("img", { class: "thumb", src: `/assets/img/pack-${part.sku}.webp`, alt: "", width: "44", height: "64", loading: "lazy" }));
      const stepper = KG.stepper({ value: line.qty, min: 1, max: 99, label: `Jumlah ${line.label} ${line.type === "bundle" ? line.detail : ""}`.trim(), compact: true, id: key, onChange: (value) => cart.setQty(key, value) });
      lines.append(
        h("li", { class: "sum-line" },
          media,
          h("div", {},
            h("p", { class: "sum-line__name", text: line.label }),
            h("p", { class: "sum-line__variant", text: line.type === "bundle" ? `Isi: ${line.detail}` : line.detail }),
            h("div", { class: "sum-line__actions" }, stepper.el, h("button", { class: "link-btn", type: "button", "aria-label": `Hapus ${line.label} dari pesanan`, onclick: () => cart.remove(key) }, icon("trash", "icon--sm"), " Hapus")),
          ),
          h("p", { class: "sum-line__total", text: rupiah(line.lineTotal) }),
        ),
      );
    }
    for (const item of cart.items) {
      const key = cart.keyOf(item);
      if (present.has(key)) continue;
      lines.append(h("li", { class: "sum-line" }, h("div"), h("div", {}, h("p", { class: "sum-line__name", text: "Pilihan tidak tersedia lagi" }), h("button", { class: "link-btn", type: "button", onclick: () => cart.remove(key) }, icon("trash", "icon--sm"), " Hapus dari pesanan")), h("div")));
    }
    refs.summaryHost.append(lines);

    const totals = h("dl", { class: "totals" });
    const row = (label, value, cls) => totals.append(h("div", { class: `totals__row${cls ? ` ${cls}` : ""}` }, h("dt", { text: label }), h("dd", { text: value })));
    if (q.subtotal !== null) {
      if (q.bundleSavings > 0) {
        row("Harga normal", rupiah(q.regularSubtotal), "is-muted");
        row("Hemat bundling", `- ${rupiah(q.bundleSavings)}`, "is-save");
      }
      row("Subtotal", rupiah(q.subtotal));
      if (q.discountAmount > 0) row(`Diskon (${q.discount.code})`, `- ${rupiah(q.discountAmount)}`, "is-save");
      row("Ongkos kirim", q.shipping.fee === null ? "Pilih pengiriman" : q.shipping.fee === 0 ? "Gratis" : rupiah(q.shipping.fee), q.shipping.fee === null ? "is-muted" : "");
      if (q.serviceFee > 0) row("Biaya layanan", rupiah(q.serviceFee));
      row("Total bayar", q.total === null ? "Lengkapi data" : rupiah(q.total), "is-strong");
    } else {
      row("Total bayar", "Menunggu harga", "is-muted");
    }
    refs.summaryHost.append(totals);
  }

  function renderEmpty() {
    host.replaceChildren(
      h("div", { class: "panel co-empty" },
        icon("cart", "icon--xl"),
        h("h2", { class: "panel__title", text: "Keranjangmu masih kosong" }),
        h("p", { text: "Pilih rasa favoritmu atau hemat dengan bundling, lalu kembali ke sini untuk checkout." }),
        h("div", { class: "inline-actions" },
          h("a", { class: "btn btn--primary", href: "/#produk", text: "Lihat Produk" }),
          h("a", { class: "btn btn--dark", href: "/#bundling", text: "Pilih Bundling" }),
        ),
      ),
    );
  }

  /* ------------------------------------------------------------ submit: confirm, then create the order */
  function onSubmit() {
    if (state.busy) return;
    refs.alert.replaceChildren();
    const problems = validate();
    const q = state.quote;
    const errors = (q?.issues ?? []).filter((i) => i.severity === "error" && i.code !== "ordering_closed");
    if (problems.length || errors.length || !q?.canCheckout) {
      showSummary(problems, !problems.length ? (errors[0]?.message ?? "Pesanan belum dapat dilanjutkan. Periksa ringkasan pesanan.") : undefined);
      if (problems[0]) focusProblem(problems[0].name);
      return;
    }
    openConfirm();
  }

  function openConfirm() {
    const q = state.quote;
    const v = state.values;
    const method = q.paymentMethods.find((m) => m.id === state.method);
    const close = () => {
      modal.remove();
      document.removeEventListener("keydown", onKey);
      refs.submit.focus();
    };
    const onKey = (event) => {
      if (event.key === "Escape" && !state.busy) close();
      if (event.key === "Tab") {
        const focusable = Array.from(modal.querySelectorAll("button:not([disabled]), a[href]"));
        if (!focusable.length) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      }
    };
    const confirmButton = h("button", { class: "btn btn--primary btn--lg", type: "button" }, "Ya, Buat Pesanan dan Bayar");
    const backButton = h("button", { class: "btn btn--ghost-dark btn--lg", type: "button", text: "Kembali dan ubah", onclick: close });
    const status = h("div", { "aria-live": "assertive" });
    const modal = h("div", { class: "modal", role: "dialog", "aria-modal": "true", "aria-labelledby": "m-title" },
      h("div", { class: "modal__panel" },
        h("h2", { class: "modal__title", id: "m-title", text: "Periksa pesanan Anda" }),
        h("p", { class: "panel__hint", text: "Setelah dikonfirmasi, pesanan dibuat dan stok ditahan untukmu selama batas waktu pembayaran." }),
        h("dl", { class: "review-list" },
          h("div", {}, h("dt", { text: "Pesanan" }), h("dd", {}, h("ul", {}, q.lines.map((l) => h("li", { text: `${l.qty} × ${l.label}${l.type === "bundle" ? ` (${l.detail})` : ""} · ${rupiah(l.lineTotal)}` }))))),
          h("div", {}, h("dt", { text: "Penerima" }), h("dd", { text: `${v.name.trim()} · ${v.phone.trim()}${v.email.trim() ? ` · ${v.email.trim()}` : ""}` })),
          h("div", {}, h("dt", { text: "Alamat" }), h("dd", { text: [v.line.trim(), v.village.trim(), `Kec. ${v.district.trim()}`, v.city.trim(), v.province, v.postalCode.trim()].filter(Boolean).join(", ") })),
          h("div", {}, h("dt", { text: "Pengiriman" }), h("dd", { text: `${q.shipping.selected.label}${q.shipping.selected.eta ? ` · estimasi ${q.shipping.selected.eta}` : ""} · ${q.shipping.fee === 0 ? "Gratis" : rupiah(q.shipping.fee)}` })),
          h("div", {}, h("dt", { text: "Pembayaran" }), h("dd", { text: method?.label ?? "" })),
          h("div", {}, h("dt", { text: "Total bayar" }), h("dd", { class: "price__now", text: rupiah(q.total) })),
        ),
        status,
        h("div", { class: "modal__actions" }, backButton, confirmButton),
      ),
    );
    confirmButton.addEventListener("click", async () => {
      state.busy = true;
      confirmButton.disabled = true;
      backButton.disabled = true;
      confirmButton.replaceChildren(h("span", { class: "spinner", "aria-hidden": "true" }), " Membuat pesanan...");
      const outcome = await placeOrder();
      if (outcome.ok) return; // the page is leaving
      state.busy = false;
      confirmButton.disabled = false;
      backButton.disabled = false;
      confirmButton.textContent = "Coba lagi";
      status.replaceChildren(h("div", { class: "alert alert--error", role: "alert" }, icon("alert"), h("div", {}, h("p", { text: outcome.message }), outcome.hint ? h("p", { text: outcome.hint }) : null)));
      if (outcome.close) {
        close();
        showSummary(outcome.problems || [], outcome.problems?.length ? undefined : outcome.message);
        if (outcome.problems?.[0]) focusProblem(outcome.problems[0].name);
      }
    });
    document.addEventListener("keydown", onKey);
    document.body.append(modal);
    confirmButton.focus();
  }

  function randomKey() {
    const bytes = new Uint8Array(18);
    crypto.getRandomValues(bytes);
    return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  /** The same cart and form always reuse the same key, so a retry (double click, flaky network) can never make a second order. */
  function idempotencyKey(payload) {
    const fingerprint = JSON.stringify([payload.items, payload.customer, payload.address, payload.shippingRateId, payload.paymentMethod, payload.discountCode ?? null]);
    try {
      const saved = JSON.parse(session.getItem(IDEM_KEY) || "null");
      if (saved?.fp === fingerprint && typeof saved.key === "string") return saved.key;
    } catch {
      /* new key */
    }
    const key = randomKey();
    session.setItem(IDEM_KEY, JSON.stringify({ fp: fingerprint, key }));
    return key;
  }

  async function placeOrder() {
    const v = state.values;
    const payload = {
      items: cart.payload(),
      customer: { name: v.name.trim(), phone: v.phone.trim(), email: v.email.trim() },
      address: { line: v.line.trim(), province: v.province, city: v.city.trim(), district: v.district.trim(), village: v.village.trim(), postalCode: v.postalCode.trim(), notes: v.notes.trim() },
      shippingRateId: state.shippingId,
      paymentMethod: state.method,
      discountCode: state.code || undefined,
      consent: true,
      website: refs.honeypot?.value || "",
    };
    payload.idempotencyKey = idempotencyKey(payload);
    try {
      const result = await api("/api/orders", { method: "POST", body: payload });
      rememberOrder(result.order.code, result.token);
      state.leaving = true; // so clearing the cart below does not flash the empty state before the page changes
      cart.clear();
      session.removeItem(DRAFT_KEY);
      session.removeItem(IDEM_KEY);
      location.assign(`/pesanan/?kode=${encodeURIComponent(result.order.code)}#t=${encodeURIComponent(result.token)}`);
      return { ok: true };
    } catch (error) {
      if (error.network) return { ok: false, message: error.message, hint: "Pesanan Anda tidak akan ganda: sistem mengenali percobaan yang sama. Silakan tekan Coba lagi." };
      const name = FIELD_OF[error.details?.field];
      if (error.code === "cart_invalid" || error.code === "insufficient_stock") {
        requote();
        return { ok: false, close: true, message: error.message, problems: [] };
      }
      if (name) {
        setError(name, error.message);
        return { ok: false, close: true, message: error.message, problems: [{ name, message: error.message }] };
      }
      if (error.code === "ordering_closed") return { ok: false, message: error.message };
      if (error.status === 429) return { ok: false, message: "Terlalu banyak percobaan dalam waktu singkat.", hint: "Tunggu beberapa menit lalu coba lagi, atau hubungi kami lewat WhatsApp." };
      if (error.code === "method_unavailable") {
        requote();
        return { ok: false, close: true, message: error.message, problems: [{ name: "payment", message: error.message }] };
      }
      return { ok: false, message: error.message, hint: "Jika masalah berlanjut, hubungi kami lewat WhatsApp." };
    }
  }

  function rememberOrder(code, token) {
    try {
      const list = JSON.parse(localStorage.getItem(ORDERS_KEY) || "[]").filter((o) => o.code !== code);
      list.unshift({ code, token, at: Date.now() });
      localStorage.setItem(ORDERS_KEY, JSON.stringify(list.slice(0, 5)));
    } catch {
      /* the link on the next page still works */
    }
  }

  /* ------------------------------------------------------------ start */
  window.addEventListener("kg:cart", () => {
    if (!state.store || state.leaving) return;
    if (cart.items.length === 0) {
      renderEmpty();
      return;
    }
    if (!refs.form?.isConnected) {
      build();
      renderDynamic();
    }
    requote();
  });

  KG.ready.then(() => {
    state.store = KG.store;
    if (!state.store?.orderingOpen) return; // the server already shows the "not open yet" card
    if (cart.items.length === 0) return renderEmpty();
    loadDraft();
    build();
    refs.alert.replaceChildren();
    requote();
  });
})();

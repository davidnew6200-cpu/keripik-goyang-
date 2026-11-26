/* ==========================================================================
   KERIPIK GOYANG: order status and payment page. Plain JavaScript, no dependencies. Needs shop.js (window.KG).

   An order is opened with its code plus a private token that lives in the address after the "#" (so it is never sent
   to a server or written to an access log). The page only DISPLAYS what the server reports. It never decides that an
   order is paid: landing here after paying changes nothing until the payment provider's verified notification (or the
   shop owner, for a manual transfer) has been processed, which the server checks on every refresh.
   ========================================================================== */
(function () {
  "use strict";

  const KG = window.KG;
  const host = document.querySelector("[data-order]");
  if (!KG || !host) return;
  const { $, $$, h, icon, rupiah, api, toast, cart } = KG;

  const ORDERS_KEY = "kg_orders_v1";
  const MAX_PROOF_BYTES = 3 * 1024 * 1024;
  const PROOF_TYPES = ["image/jpeg", "image/png", "image/webp", "application/pdf"];
  const S = { code: null, token: null, view: null, signature: "", poll: 0, tick: 0, qrUrl: null, qrFor: null, started: 0, offline: false, picker: false };

  const fmtDate = (iso) => (iso ? `${new Date(iso).toLocaleString("id-ID", { timeZone: "Asia/Jakarta", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })} WIB` : "");
  const tone = (status) => (["paid", "processing", "ready_to_ship", "shipped", "delivered"].includes(status) ? "ok" : ["cancelled", "refunded"].includes(status) ? "bad" : "wait");
  const AWAITING = ["pending_payment", "payment_verification"];

  /* ------------------------------------------------------------ remembered orders (this device only) */
  const recent = () => {
    try {
      const list = JSON.parse(localStorage.getItem(ORDERS_KEY) || "[]");
      return Array.isArray(list) ? list.filter((o) => typeof o?.code === "string" && typeof o?.token === "string") : [];
    } catch {
      return [];
    }
  };
  const remember = (code, token) => {
    try {
      const list = recent().filter((o) => o.code !== code);
      list.unshift({ code, token, at: Date.now() });
      localStorage.setItem(ORDERS_KEY, JSON.stringify(list.slice(0, 5)));
    } catch {
      /* the address still works */
    }
  };
  const forget = (code) => {
    try {
      localStorage.setItem(ORDERS_KEY, JSON.stringify(recent().filter((o) => o.code !== code)));
    } catch {
      /* nothing to do */
    }
  };

  /* ------------------------------------------------------------ small widgets */
  async function copy(text, label) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const area = h("textarea", { "aria-hidden": "true", style: "position:fixed;opacity:0" });
      area.value = text;
      document.body.append(area);
      area.select();
      try {
        document.execCommand("copy");
      } catch {
        /* the toast below still tells the truth about what happened */
      }
      area.remove();
    }
    toast(`${label} disalin.`, { kind: "ok", ms: 2200 });
  }

  const copyButton = (text, label) => h("button", { class: "btn btn--dark btn--sm", type: "button", "aria-label": label, onclick: () => copy(text, label.replace(/^Salin /, "")) }, icon("copy", "icon--sm"), "Salin");

  const copyRow = (caption, value, label) => h("div", { class: "copy-row" }, h("div", {}, h("small", { text: caption }), h("strong", { text: value })), copyButton(value.replace(/\s/g, ""), label));

  function confirmDialog({ title, text, confirmLabel, cancelLabel = "Kembali" }) {
    return new Promise((resolve) => {
      const previous = document.activeElement;
      const done = (answer) => {
        modal.remove();
        document.removeEventListener("keydown", onKey);
        previous?.focus?.();
        resolve(answer);
      };
      const onKey = (event) => {
        if (event.key === "Escape") done(false);
        if (event.key === "Tab") {
          const focusable = $$("button", modal);
          const first = focusable[0];
          const last = focusable[focusable.length - 1];
          if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
          else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
        }
      };
      const yes = h("button", { class: "btn btn--primary btn--lg", type: "button", text: confirmLabel, onclick: () => done(true) });
      const modal = h("div", { class: "modal", role: "dialog", "aria-modal": "true", "aria-labelledby": "dlg-title" },
        h("div", { class: "modal__panel" }, h("h2", { class: "modal__title", id: "dlg-title", text: title }), h("p", { text }),
          h("div", { class: "modal__actions" }, h("button", { class: "btn btn--ghost-dark btn--lg", type: "button", text: cancelLabel, onclick: () => done(false) }), yes)),
      );
      document.addEventListener("keydown", onKey);
      document.body.append(modal);
      yes.focus();
    });
  }

  /* ------------------------------------------------------------ loading and refreshing */
  const headers = () => ({ "X-Order-Token": S.token });

  async function load({ quiet = false } = {}) {
    try {
      const view = await api(`/api/orders/${encodeURIComponent(S.code)}`, { headers: headers() });
      S.offline = false;
      apply(view);
    } catch (error) {
      if (error.network) {
        S.offline = true;
        if (!quiet || !S.view) renderOffline(error.message);
        return;
      }
      if (error.status === 404) {
        stopTimers();
        renderLookup(S.code, "Pesanan tidak ditemukan. Periksa nomor pesanan dan nomor WhatsApp yang dipakai saat memesan.");
        return;
      }
      if (!quiet) renderError(error.message);
    }
  }

  function apply(view) {
    const previous = S.view?.order?.status;
    S.view = view;
    const o = view.order;
    const signature = JSON.stringify([o.status, o.timeline.length, o.tracking, view.payment?.id, view.payment?.status, view.payment?.proofs?.length, view.payment?.vaNumber, view.payment?.expiresAt, view.paymentError?.code]);
    const first = !S.signature;
    const changed = signature !== S.signature;
    if (previous && AWAITING.includes(previous) && o.status === "paid") toast("Pembayaran diterima. Terima kasih!", { kind: "ok" });
    S.signature = signature;
    if (changed || first) render();
    schedule();
  }

  function stopTimers() {
    clearTimeout(S.poll);
    clearInterval(S.tick);
  }

  function schedule() {
    clearTimeout(S.poll);
    if (!S.view || !AWAITING.includes(S.view.order.status)) return;
    const waited = Date.now() - S.started;
    const delay = waited < 3 * 60_000 ? 5000 : 12_000;
    S.poll = setTimeout(async () => {
      if (!document.hidden) await load({ quiet: true });
      else schedule();
    }, delay);
  }

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && S.view) load({ quiet: true });
  });

  /* ------------------------------------------------------------ rendering */
  function setUrl() {
    history.replaceState(null, "", `/pesanan/?kode=${encodeURIComponent(S.code)}#t=${encodeURIComponent(S.token)}`);
  }

  function render() {
    const v = S.view;
    const o = v.order;
    clearInterval(S.tick);
    const waFloat = $("[data-wa-float]");
    if (waFloat) waFloat.href = v.whatsapp.order;
    host.replaceChildren(
      h("div", { class: "order-head" },
        h("div", {}, h("p", { class: "eyebrow", text: "Nomor pesanan" }), h("p", { class: "order-code" }, o.code, copyButton(o.code, "Salin nomor pesanan"))),
        h("span", { class: `status-badge status-badge--${tone(o.status)}`, role: "status" }, o.statusLabel),
      ),
      h("div", { class: "order-grid" }, h("div", { class: "order-main" }, mainPanel(v)), h("aside", { class: "order-side" }, detailsCard(o), timelineCard(o), helpCard(v))),
    );
    startCountdown();
    loadQr();
  }

  function renderOffline(message) {
    if (S.view) {
      $(".offline-note", host)?.remove();
      host.prepend(h("div", { class: "alert alert--warn offline-note", role: "status" }, icon("alert"), h("p", { text: `${message} Kami mencoba lagi otomatis.` })));
      schedule();
      return;
    }
    host.replaceChildren(h("div", { class: "alert alert--error", role: "alert" }, icon("alert"), h("div", {}, h("p", { text: message }), h("button", { class: "btn btn--dark btn--sm", type: "button", text: "Coba lagi", onclick: () => load() }))));
  }

  function renderError(message) {
    host.replaceChildren(h("div", { class: "alert alert--error", role: "alert" }, icon("alert"), h("div", {}, h("p", { text: message }), h("p", {}, h("a", { href: KG.store?.whatsapp?.website, target: "_blank", rel: "noopener noreferrer", text: "Hubungi kami lewat WhatsApp" })))));
  }

  /* ---- the main panel depends on the order's state */
  function mainPanel(v) {
    const o = v.order;
    switch (o.status) {
      case "pending_payment":
        return payPanel(v);
      case "payment_verification":
        return verifyPanel(v);
      case "paid":
        return infoCard("check-circle", "Pembayaran diterima", "Terima kasih! Pesananmu akan segera disiapkan. Halaman ini diperbarui otomatis saat statusnya berubah, atau cek lagi kapan saja lewat menu Cek Pesanan.", "ok");
      case "processing":
      case "ready_to_ship":
        return infoCard("package", o.status === "processing" ? "Pesanan sedang diproses" : "Pesanan siap dikirim", "Kami sedang menyiapkan pesananmu. Nomor resi akan tampil di sini setelah pesanan dikirim.", "ok");
      case "shipped":
        return shippedPanel(o);
      case "delivered":
        return infoCard("check-circle", "Pesanan selesai", "Terima kasih sudah belanja di Keripik Goyang. Jika ada kendala dengan pesananmu, hubungi kami lewat WhatsApp resmi.", "ok", [h("a", { class: "btn btn--wa btn--sm", href: v.whatsapp.complaint, target: "_blank", rel: "noopener noreferrer" }, icon("whatsapp", "icon--fill"), "Sampaikan keluhan", h("span", { class: "sr-only", text: " (buka di tab baru)" }))]);
      case "cancelled":
        return infoCard("info", "Pesanan dibatalkan", o.cancelReason ? `Alasan: ${o.cancelReason}.` : "Pesanan ini sudah dibatalkan.", "warn", [h("a", { class: "btn btn--primary btn--sm", href: "/#produk", text: "Pesan lagi" })]);
      case "refunded":
        return infoCard("info", "Pesanan dikembalikan", "Pengembalian dana mengikuti kebijakan refund kami. Jika ada pertanyaan, hubungi kami lewat WhatsApp resmi dengan menyebut nomor pesanan.", "warn", [h("a", { class: "btn btn--wa btn--sm", href: v.whatsapp.order, target: "_blank", rel: "noopener noreferrer" }, icon("whatsapp", "icon--fill"), "Tanya soal pesanan", h("span", { class: "sr-only", text: " (buka di tab baru)" }))]);
      default:
        return infoCard("info", o.statusLabel, "", "info");
    }
  }

  function infoCard(iconName, title, text, kind, actions) {
    return h("section", { class: "panel", "aria-live": "polite" },
      h("div", { class: `alert alert--${kind}`, style: "margin-top:0" }, icon(iconName), h("div", {}, h("p", { text: title, style: "font-weight:800;font-size:1.1rem" }), text ? h("p", { text }) : null)),
      actions?.length ? h("div", { class: "inline-actions" }, actions) : null,
    );
  }

  function shippedPanel(o) {
    const t = o.tracking;
    return h("section", { class: "panel" },
      h("div", { class: "alert alert--ok", style: "margin-top:0" }, icon("truck"), h("div", {}, h("p", { style: "font-weight:800;font-size:1.1rem", text: "Pesanan sedang dalam pengiriman" }), h("p", { text: o.shippedAt ? `Dikirim ${fmtDate(o.shippedAt)}.` : "Pesananmu sudah dikirim." }))),
      t ? h("div", { style: "margin-top:1rem" }, copyRow(`Resi ${t.courier}`, t.number, "Salin nomor resi"), h("p", { class: "panel__hint", style: "margin-top:.6rem", text: "Lacak paket dengan nomor resi ini di aplikasi atau situs kurir." })) : h("p", { class: "panel__hint", style: "margin-top:1rem", text: "Nomor resi belum dicantumkan. Jika kamu membutuhkannya, tanyakan lewat WhatsApp resmi." }),
    );
  }

  /* ---- paying */
  function payPanel(v) {
    const p = v.payment;
    const failed = !p || ["failed", "expired", "cancelled"].includes(p.status);
    const box = h("section", { class: "panel pay-box", "aria-labelledby": "pay-title" }, h("h2", { class: "panel__title", id: "pay-title", text: failed ? "Pembayaran" : `Bayar dengan ${p.label}` }));
    if (v.paymentError || (p && p.status === "failed")) {
      box.append(h("div", { class: "alert alert--error", role: "alert", style: "margin-top:0" }, icon("alert"), h("div", {}, h("p", { text: "Pembayaran belum dapat dimulai atau tidak berhasil." }), h("p", { text: p?.error || v.paymentError?.message || "Silakan pilih metode pembayaran lagi, atau hubungi kami lewat WhatsApp." }))));
    } else if (p && p.status === "expired") {
      box.append(h("div", { class: "alert alert--warn", style: "margin-top:0" }, icon("clock"), h("p", { text: "Waktu pembayaran sebelumnya sudah habis. Pilih metode pembayaran untuk membuat pembayaran baru." })));
    }
    if (failed || S.picker) {
      box.append(methodPicker(v, failed));
    } else {
      box.append(
        h("p", { class: "pay-amount" }, h("span", { text: "Total yang harus dibayar" }), h("strong", { text: rupiah(p.amount) })),
        h("p", {}, h("span", { class: "countdown", "data-countdown": p.expiresAt }, icon("clock", "icon--sm"), h("span", { "data-countdown-text": "" }, "Menghitung..."))),
      );
      if (p.kind === "qr") box.append(qrBlock(p));
      else if (p.kind === "va") box.append(vaBlock(p));
      else if (p.kind === "manual") box.append(manualBlock(p));
      box.append(
        h("div", { class: "alert alert--info", "aria-live": "polite" }, icon("info"), h("p", { text: p.kind === "manual" ? "Setelah mengunggah bukti, tim kami akan memeriksanya. Status berubah menjadi dibayar setelah pembayaran terverifikasi." : "Status berubah otomatis setelah pembayaran terkonfirmasi. Tidak perlu mengirim bukti dan tidak perlu menekan tombol apa pun." })),
        h("div", { class: "inline-actions" },
          h("button", { class: "btn btn--ghost-dark btn--sm", type: "button", text: "Ganti metode pembayaran", onclick: () => { S.picker = true; render(); } }),
          h("button", { class: "btn btn--ghost-dark btn--sm", type: "button", text: "Cek status sekarang", onclick: () => load() }),
        ),
      );
      if (KG.store?.demo && p.kind !== "manual") box.append(demoBox());
    }
    box.append(cancelRow());
    return box;
  }

  function methodPicker(v, failed) {
    const total = v.order.total;
    const methods = (KG.store?.paymentMethods ?? []).filter((m) => total >= m.min && (m.max === null || total <= m.max));
    const group = h("fieldset", { class: "opts" }, h("legend", { text: "Pilih metode pembayaran" }));
    let chosen = v.payment?.status === "pending" ? v.payment.method : methods[0]?.id;
    for (const m of methods) {
      const input = h("input", { class: "opt__input", type: "radio", name: "retry", value: m.id, checked: m.id === chosen });
      input.addEventListener("change", () => (chosen = m.id));
      group.append(h("label", { class: "opt" }, input, h("span", { class: "opt__body" }, h("span", { class: "opt__radio", "aria-hidden": "true" }), h("span", { class: "opt__name", text: m.label }), h("span", { class: "opt__meta", text: m.hint }), h("span", { class: "opt__price" }, icon(m.kind === "qr" ? "qr" : "bank", "icon--sm")))));
    }
    const status = h("div", { "aria-live": "assertive" });
    const go = h("button", { class: "btn btn--primary btn--lg", type: "button", text: failed ? "Lanjutkan Pembayaran" : "Pakai metode ini" });
    go.addEventListener("click", async () => {
      if (!chosen) return;
      go.disabled = true;
      go.replaceChildren(h("span", { class: "spinner", "aria-hidden": "true" }), " Memproses...");
      try {
        const view = await api(`/api/orders/${encodeURIComponent(S.code)}/pay`, { method: "POST", body: { paymentMethod: chosen }, headers: headers() });
        S.picker = false;
        S.signature = "";
        apply(view);
      } catch (error) {
        go.disabled = false;
        go.textContent = failed ? "Lanjutkan Pembayaran" : "Pakai metode ini";
        status.replaceChildren(h("div", { class: "alert alert--error", role: "alert" }, icon("alert"), h("p", { text: error.message })));
      }
    });
    return h("div", {}, methods.length ? group : h("p", { class: "alert alert--warn", text: "Belum ada metode pembayaran yang tersedia untuk pesanan ini. Silakan hubungi kami lewat WhatsApp." }), status,
      h("div", { class: "inline-actions" }, methods.length ? go : null, !failed ? h("button", { class: "btn btn--ghost-dark btn--lg", type: "button", text: "Batal", onclick: () => { S.picker = false; render(); } }) : null));
  }

  function qrBlock(p) {
    return h("div", { class: "qr-box", "data-qr": "" },
      h("p", { class: "panel__hint", "data-qr-status": "", text: p.qr?.available ? "Memuat kode QR..." : "Kode QR belum tersedia." }),
      h("img", { alt: `Kode QRIS untuk membayar ${rupiah(p.amount)}`, hidden: true, width: "280", height: "280" }),
      KG.store?.demo ? h("p", { class: "alert alert--warn", style: "margin-top:0" }, icon("alert"), "Mode demo: ini gambar contoh dari gateway palsu dan tidak dapat dipindai. Pakai tombol simulasi di bawah.") : null,
      h("a", { class: "btn btn--dark btn--sm", "data-qr-save": "", hidden: true, download: "qris-keripik-goyang.png" }, icon("upload", "icon--sm"), "Simpan gambar QR"),
      h("ol", { class: "how" },
        h("li", { text: "Buka aplikasi e-wallet atau mobile banking yang mendukung QRIS." }),
        h("li", { text: "Pilih Scan / Bayar, lalu pindai kode QR di atas (atau unggah gambar QR yang disimpan)." }),
        h("li", { text: `Pastikan nominal ${rupiah(p.amount)} sesuai, lalu selesaikan pembayaran.` }),
      ),
    );
  }

  async function loadQr() {
    const box = $("[data-qr]", host);
    const p = S.view?.payment;
    if (!box || !p?.qr) return;
    const img = $("img", box);
    const status = $("[data-qr-status]", box);
    const save = $("[data-qr-save]", box);
    const show = (url) => {
      img.src = url;
      img.hidden = false;
      status.hidden = true;
      save.href = url;
      save.hidden = false;
    };
    if (S.qrFor === p.id && S.qrUrl) return show(S.qrUrl);
    if (!p.qr.available) return;
    try {
      const response = await fetch(p.qr.imageUrl, { headers: headers(), credentials: "same-origin" });
      if (!response.ok) throw new Error(String(response.status));
      const blob = await response.blob();
      if (S.qrUrl) URL.revokeObjectURL(S.qrUrl);
      S.qrUrl = URL.createObjectURL(blob);
      S.qrFor = p.id;
      show(S.qrUrl);
    } catch {
      status.hidden = false;
      status.replaceChildren("Kode QR belum dapat ditampilkan. ", h("button", { class: "link-btn", type: "button", text: "Muat ulang kode QR", onclick: () => { status.textContent = "Memuat kode QR..."; loadQr(); } }));
    }
  }

  function vaBlock(p) {
    return h("div", {},
      copyRow(`Nomor virtual account ${p.vaBank ?? ""}`.trim(), p.vaNumber ?? "-", "Salin nomor virtual account"),
      copyRow("Nominal tepat", rupiah(p.amount), "Salin nominal"),
      h("ol", { class: "how" },
        h("li", { text: `Buka aplikasi mobile banking atau ATM ${p.vaBank ?? ""}.`.replace("  ", " ") }),
        h("li", { text: "Pilih Transfer, lalu Virtual Account, dan masukkan nomor di atas." }),
        h("li", { text: "Periksa nama dan nominal, lalu selesaikan pembayaran." }),
      ),
    );
  }

  function manualBlock(p) {
    const m = p.manual;
    return h("div", {},
      copyRow(`Bank ${m.bankName}`, m.accountNumber, "Salin nomor rekening"),
      h("p", { class: "panel__hint", style: "margin-top:.5rem", text: `Atas nama ${m.accountHolder}` }),
      copyRow("Nominal tepat", rupiah(p.amount), "Salin nominal"),
      h("ol", { class: "how" },
        h("li", { text: "Transfer sesuai nominal di atas ke rekening tersebut." }),
        h("li", { text: "Simpan bukti transfer (tangkapan layar atau foto)." }),
        h("li", { text: "Unggah bukti transfer di bawah ini." }),
      ),
      uploadBox(p),
    );
  }

  function uploadBox(p) {
    const proofs = p.proofs ?? [];
    const input = h("input", { class: "field__input", type: "file", id: "proof-file", accept: PROOF_TYPES.join(","), "aria-describedby": "proof-hint" });
    const preview = h("img", { class: "upload__preview", alt: "Pratinjau bukti transfer", hidden: true });
    const message = h("div", { "aria-live": "polite" });
    const send = h("button", { class: "btn btn--primary", type: "button", disabled: true, text: "Kirim bukti transfer" });
    let file = null;
    input.addEventListener("change", () => {
      file = input.files?.[0] ?? null;
      message.replaceChildren();
      preview.hidden = true;
      send.disabled = true;
      if (!file) return;
      if (!PROOF_TYPES.includes(file.type)) return void message.append(h("p", { class: "field__error", text: "Format berkas tidak didukung. Gunakan JPG, PNG, WebP, atau PDF." }));
      if (file.size > MAX_PROOF_BYTES) return void message.append(h("p", { class: "field__error", text: "Ukuran berkas maksimal 3 MB." }));
      if (file.type.startsWith("image/")) {
        preview.src = URL.createObjectURL(file);
        preview.hidden = false;
      }
      send.disabled = false;
    });
    send.addEventListener("click", async () => {
      if (!file) return;
      send.disabled = true;
      send.replaceChildren(h("span", { class: "spinner", "aria-hidden": "true" }), " Mengunggah...");
      try {
        const dataBase64 = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
          reader.onerror = () => reject(new Error("Berkas tidak dapat dibaca."));
          reader.readAsDataURL(file);
        });
        const view = await api(`/api/orders/${encodeURIComponent(S.code)}/proof`, { method: "POST", body: { dataBase64 }, headers: headers() });
        toast("Bukti transfer terkirim. Kami akan memeriksanya.", { kind: "ok" });
        S.signature = "";
        apply(view);
      } catch (error) {
        send.disabled = false;
        send.textContent = "Kirim bukti transfer";
        message.replaceChildren(h("div", { class: "alert alert--error", role: "alert" }, icon("alert"), h("p", { text: error.message })));
      }
    });
    return h("div", { class: "upload" },
      h("label", { class: "field__label", for: "proof-file", text: "Unggah bukti transfer" }),
      input,
      h("p", { class: "field__hint", id: "proof-hint", text: "JPG, PNG, WebP atau PDF, maksimal 3 MB." }),
      preview, message, send,
      proofs.length ? h("ul", { class: "proof-list" }, proofs.map((x, i) => h("li", { text: `Bukti ${i + 1}: ${fmtDate(x.uploadedAt)} · ${x.verdict === "approved" ? "diterima" : x.verdict === "rejected" ? "belum dapat diterima" : "menunggu pemeriksaan"}` }))) : null,
    );
  }

  function verifyPanel(v) {
    const p = v.payment;
    const box = h("section", { class: "panel pay-box", "aria-labelledby": "ver-title" },
      h("h2", { class: "panel__title", id: "ver-title", text: "Bukti transfer sedang diperiksa" }),
      h("div", { class: "alert alert--info", style: "margin-top:0" }, icon("info"), h("p", { text: "Terima kasih, bukti transfermu sudah kami terima. Pesanan diproses setelah pembayaran terverifikasi. Halaman ini diperbarui otomatis." })),
    );
    if (p?.kind === "manual") {
      box.append(h("p", { class: "pay-amount", style: "margin-top:1rem" }, h("span", { text: "Total transfer" }), h("strong", { text: rupiah(p.amount) })));
      if ((p.proofs?.length ?? 0) < 5) box.append(h("details", {}, h("summary", { class: "link-btn", text: "Unggah bukti lagi" }), uploadBox(p)));
      else box.append(h("ul", { class: "proof-list" }, p.proofs.map((x, i) => h("li", { text: `Bukti ${i + 1}: ${fmtDate(x.uploadedAt)}` }))));
    }
    box.append(h("div", { class: "inline-actions" }, h("a", { class: "btn btn--wa btn--sm", href: v.whatsapp.payment, target: "_blank", rel: "noopener noreferrer" }, icon("whatsapp", "icon--fill"), "Tanya soal pembayaran", h("span", { class: "sr-only", text: " (buka di tab baru)" }))));
    box.append(cancelRow());
    return box;
  }

  function cancelRow() {
    return h("div", { class: "inline-actions" },
      h("button", { class: "link-btn", type: "button", text: "Batalkan pesanan ini", onclick: async () => {
        const yes = await confirmDialog({ title: "Batalkan pesanan?", text: "Pesanan dibatalkan dan stok dilepas. Jika kamu sudah membayar, jangan batalkan: hubungi kami lewat WhatsApp resmi.", confirmLabel: "Ya, batalkan pesanan" });
        if (!yes) return;
        try {
          const view = await api(`/api/orders/${encodeURIComponent(S.code)}/cancel`, { method: "POST", body: {}, headers: headers() });
          S.signature = "";
          apply(view);
          toast("Pesanan dibatalkan.", { kind: "ok" });
        } catch (error) {
          toast(error.message, { kind: "warn", ms: 8000 });
        }
      } }),
    );
  }

  /* ---- demo mode only */
  function demoBox() {
    const run = async (action, label) => {
      try {
        await api("/api/demo/simulate", { method: "POST", body: { code: S.code, token: S.token, action } });
        toast(`${label} dikirim ke gateway lokal.`, { ms: 2500 });
        await load();
      } catch (error) {
        toast(error.message, { kind: "warn", ms: 6000 });
      }
    };
    return h("div", { class: "demo-box" },
      h("h3", { text: "Simulasi pembayaran (hanya mode demo)" }),
      h("p", { text: "Gateway di sini palsu. Tombol ini membuat gateway lokal mengirim notifikasi bertanda tangan, seperti yang dilakukan penyedia pembayaran sungguhan." }),
      h("div", { class: "inline-actions" },
        h("button", { class: "btn btn--dark btn--sm", type: "button", text: "Anggap sudah dibayar", onclick: () => run("paid", "Pembayaran berhasil") }),
        h("button", { class: "btn btn--ghost-dark btn--sm", type: "button", text: "Anggap kedaluwarsa", onclick: () => run("expired", "Kedaluwarsa") }),
        h("button", { class: "btn btn--ghost-dark btn--sm", type: "button", text: "Anggap ditolak", onclick: () => run("denied", "Penolakan") }),
      ),
    );
  }

  /* ---- the side column */
  function detailsCard(o) {
    const kv = h("dl", { class: "kv" });
    const row = (k, val) => val && kv.append(h("div", {}, h("dt", { text: k }), h("dd", { text: val })));
    row("Tanggal pesanan", fmtDate(o.createdAt));
    row("Penerima", `${o.customer.name} · ${o.customer.phoneMasked}`);
    row("Tujuan", o.destination);
    row("Pengiriman", o.shippingLabel);
    const lines = h("ul", { class: "sum-lines sum-lines--plain" }, o.items.map((i) => h("li", { class: "sum-line" },
      h("div", {}, h("p", { class: "sum-line__name", text: `${i.qty} × ${i.label}` }), h("p", { class: "sum-line__variant", text: i.type === "bundle" ? `Isi: ${i.composition.map((c) => `${c.qty} ${c.name}`).join(" + ")}` : i.detail })),
      h("p", { class: "sum-line__total", text: rupiah(i.lineTotal) }),
    )));
    const totals = h("dl", { class: "totals" });
    const t = (label, value, cls) => totals.append(h("div", { class: `totals__row${cls ? ` ${cls}` : ""}` }, h("dt", { text: label }), h("dd", { text: value })));
    t("Subtotal", rupiah(o.subtotal));
    if (o.bundleSavings > 0) t("Sudah hemat bundling", rupiah(o.bundleSavings), "is-save");
    if (o.discountAmount > 0) t(`Diskon (${o.discountCode})`, `- ${rupiah(o.discountAmount)}`, "is-save");
    t("Ongkos kirim", o.shippingFee === 0 ? "Gratis" : rupiah(o.shippingFee));
    if (o.serviceFee > 0) t("Biaya layanan", rupiah(o.serviceFee));
    t("Total", rupiah(o.total), "is-strong");
    return h("section", { class: "panel", "aria-labelledby": "det-title" }, h("h2", { class: "panel__title", id: "det-title", text: "Rincian pesanan" }), kv, h("div", { style: "height:1rem" }), lines, totals);
  }

  function timelineCard(o) {
    return h("section", { class: "panel", "aria-labelledby": "tl-title" }, h("h2", { class: "panel__title", id: "tl-title", text: "Riwayat" }),
      h("ol", { class: "timeline" }, [...o.timeline].reverse().map((e) => h("li", {}, e.text, h("small", { text: fmtDate(e.at) })))));
  }

  function helpCard(v) {
    const awaiting = AWAITING.includes(v.order.status);
    return h("section", { class: "panel", "aria-labelledby": "help-title" },
      h("h2", { class: "panel__title", id: "help-title", text: "Butuh bantuan?" }),
      h("p", { class: "panel__hint", text: "Hubungi WhatsApp resmi Keripik Goyang. Nomor pesananmu sudah terisi di pesan." }),
      h("div", { class: "inline-actions" },
        h("a", { class: "btn btn--wa btn--sm", href: awaiting ? v.whatsapp.payment : v.whatsapp.order, target: "_blank", rel: "noopener noreferrer" }, icon("whatsapp", "icon--fill"), awaiting ? "Kendala pembayaran" : "Kendala pesanan", h("span", { class: "sr-only", text: " (buka di tab baru)" })),
        h("a", { class: "link-btn", href: v.whatsapp.complaint, target: "_blank", rel: "noopener noreferrer", text: "Sampaikan keluhan" }),
      ),
    );
  }

  /* ---- countdown */
  function startCountdown() {
    const el = $("[data-countdown]", host);
    const text = el && $("[data-countdown-text]", el);
    if (!el || !text) return;
    const end = Date.parse(el.dataset.countdown);
    let refreshed = false;
    const update = () => {
      const left = Math.max(0, Math.floor((end - Date.now()) / 1000));
      const hh = Math.floor(left / 3600);
      const mm = String(Math.floor((left % 3600) / 60)).padStart(2, "0");
      const ss = String(left % 60).padStart(2, "0");
      text.textContent = left === 0 ? "Waktu pembayaran habis" : `Bayar sebelum ${fmtDate(el.dataset.countdown)} (sisa ${hh > 0 ? `${hh}:` : ""}${mm}:${ss})`;
      if (left === 0 && !refreshed) {
        refreshed = true;
        clearInterval(S.tick);
        setTimeout(() => load(), 1500);
      }
    };
    update();
    S.tick = setInterval(update, 1000);
  }

  /* ------------------------------------------------------------ opening an order, and looking one up */
  function open(code, token) {
    S.code = code;
    S.token = token;
    S.signature = "";
    S.started = Date.now();
    S.qrUrl = null;
    S.qrFor = null;
    remember(code, token);
    setUrl();
    host.replaceChildren(h("p", { class: "cart-note", text: "Memuat pesanan..." }));
    return load();
  }

  function renderLookup(prefillCode, notice) {
    const code = h("input", { class: "field__input", id: "lk-code", name: "code", autocomplete: "off", maxlength: 30, value: prefillCode || "", placeholder: "KG-261107-ABCDE" });
    const phone = h("input", { class: "field__input", id: "lk-phone", name: "phone", type: "tel", inputmode: "tel", autocomplete: "tel", maxlength: 24, placeholder: "0812 3456 7890" });
    const message = h("div", { "aria-live": "assertive" });
    const submit = h("button", { class: "btn btn--primary btn--lg", type: "submit", text: "Cek Pesanan" });
    if (notice) message.append(h("div", { class: "alert alert--warn", role: "alert" }, icon("alert"), h("p", { text: notice })));
    const form = h("form", { class: "panel lookup", novalidate: "", onsubmit: async (event) => {
      event.preventDefault();
      message.replaceChildren();
      if (!code.value.trim() || !phone.value.trim()) return void message.append(h("div", { class: "alert alert--error", role: "alert" }, icon("alert"), h("p", { text: "Isi nomor pesanan dan nomor WhatsApp yang dipakai saat memesan." })));
      submit.disabled = true;
      submit.replaceChildren(h("span", { class: "spinner", "aria-hidden": "true" }), " Mencari...");
      try {
        const view = await api("/api/orders/lookup", { method: "POST", body: { code: code.value.trim(), phone: phone.value.trim() } });
        S.code = view.order.code;
        S.token = view.token;
        S.signature = "";
        S.started = Date.now();
        remember(S.code, S.token);
        setUrl();
        apply(view);
      } catch (error) {
        submit.disabled = false;
        submit.textContent = "Cek Pesanan";
        message.replaceChildren(h("div", { class: "alert alert--error", role: "alert" }, icon("alert"), h("p", { text: error.message })));
      }
    } },
      h("h2", { class: "panel__title", text: "Cek pesananmu" }),
      h("p", { class: "panel__hint", text: "Masukkan nomor pesanan dan nomor WhatsApp yang kamu pakai saat memesan." }),
      h("div", { class: "field-grid" },
        h("div", { class: "field" }, h("label", { class: "field__label", for: "lk-code", text: "Nomor pesanan" }), code),
        h("div", { class: "field" }, h("label", { class: "field__label", for: "lk-phone", text: "Nomor WhatsApp" }), phone),
      ),
      message,
      h("div", { class: "inline-actions" }, submit),
    );
    const blocks = [h("p", { class: "page-lead", text: "Lihat status pesanan, petunjuk pembayaran dan nomor resi pengiriman." }), form];
    const saved = recent();
    if (saved.length) {
      blocks.push(h("section", { class: "panel lookup", "aria-labelledby": "rc-title" },
        h("h2", { class: "panel__title", id: "rc-title", text: "Pesanan terakhir di perangkat ini" }),
        h("ul", { class: "sum-lines" }, saved.map((o) => h("li", { class: "copy-row" }, h("div", {}, h("strong", { text: o.code }), h("small", { text: fmtDate(new Date(o.at).toISOString()) })),
          h("div", { class: "inline-actions", style: "margin:0" },
            h("button", { class: "btn btn--dark btn--sm", type: "button", text: "Buka", onclick: () => open(o.code, o.token) }),
            h("button", { class: "link-btn", type: "button", "aria-label": `Hapus ${o.code} dari perangkat ini`, text: "Hapus", onclick: () => { forget(o.code); renderLookup(prefillCode, notice); } }))))),
        h("p", { class: "panel__hint", text: "Hanya tersimpan di browser ini. Hapus jika perangkat ini dipakai bersama." }),
      ));
    }
    blocks.push(h("div", { class: "help-card" }, h("div", {}, h("p", { text: "Tidak menemukan pesananmu?" }), h("small", { text: "Hubungi WhatsApp resmi kami dan sebutkan nomor pesanan." })),
      h("a", { class: "btn btn--wa btn--sm", href: KG.store?.whatsapp?.general, target: "_blank", rel: "noopener noreferrer" }, icon("whatsapp", "icon--fill"), "Chat WhatsApp", h("span", { class: "sr-only", text: " (buka di tab baru)" }))));
    host.replaceChildren(...blocks);
  }

  KG.ready.then(() => {
    const params = new URLSearchParams(location.search);
    const code = (params.get("kode") || "").trim().toUpperCase();
    const token = new URLSearchParams(location.hash.slice(1)).get("t");
    if (code && token) return open(code, token);
    const saved = code ? recent().find((o) => o.code === code) : null;
    if (saved) return open(saved.code, saved.token);
    renderLookup(code);
  });
})();

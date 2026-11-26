// THE PRICING ENGINE. Takes what the browser says is in the cart (only product codes, bundle codes, compositions and
// quantities) and works out everything else on the server: prices, bundle savings, stock, shipping, discount, total.
// Nothing the browser sends about money is ever read.
import { requirementsOf } from "./stock.js";
import * as shipping from "./shipping.js";
import * as discounts from "./discounts.js";

const MAX_LINES = 30;
const MAX_QTY_PER_LINE = 99;

const issue = (code, message, extra = {}) => ({ code, message, severity: "error", ...extra });
const warn = (code, message, extra = {}) => ({ code, message, severity: "warning", ...extra });

function normalizeItems(raw, issues) {
  if (!Array.isArray(raw)) {
    issues.push(issue("invalid_cart", "Isi keranjang tidak valid."));
    return [];
  }
  if (raw.length > MAX_LINES) issues.push(issue("too_many_lines", `Maksimal ${MAX_LINES} baris per pesanan.`));
  const merged = new Map();
  for (const item of raw.slice(0, MAX_LINES)) {
    const qty = typeof item?.qty === "number" ? item.qty : Number(item?.qty);
    if (!item || typeof item !== "object" || !Number.isInteger(qty) || qty < 1 || qty > MAX_QTY_PER_LINE) {
      issues.push(issue("invalid_item", "Ada item dengan jumlah yang tidak valid."));
      continue;
    }
    let key;
    let entry;
    if (item.type === "product" && typeof item.sku === "string") {
      key = `p:${item.sku}`;
      entry = { type: "product", sku: item.sku };
    } else if (item.type === "bundle" && typeof item.bundle === "string" && typeof item.comp === "string") {
      key = `b:${item.bundle}:${item.comp}`;
      entry = { type: "bundle", bundle: item.bundle, comp: item.comp };
    } else {
      issues.push(issue("invalid_item", "Ada item yang tidak dikenal."));
      continue;
    }
    const existing = merged.get(key);
    if (existing) existing.qty += qty;
    else merged.set(key, { key, ...entry, qty });
  }
  return [...merged.values()];
}

/**
 * @param input { items, discountCode?, destination?: {province, city}, shippingRateId? }
 * @param ctx   { catalog, settings, now, orderingOpen }
 */
export function buildQuote(db, input, ctx) {
  const { catalog, settings, now, orderingOpen } = ctx;
  const issues = [];
  const items = normalizeItems(input?.items, issues);
  if (items.length === 0 && issues.length === 0) issues.push(issue("empty_cart", "Keranjang masih kosong."));

  const lines = [];
  for (const item of items) {
    if (item.type === "product") {
      const p = catalog.productsBySku[item.sku];
      if (!p || !p.enabled) {
        issues.push(issue("unknown_product", "Produk tidak tersedia.", { key: item.key }));
        continue;
      }
      if (item.qty > p.maxPerOrder) issues.push(issue("max_per_order", `Maksimal ${p.maxPerOrder} pack ${p.name} per pesanan.`, { key: item.key }));
      if (p.price == null) issues.push(issue("not_priced", `Harga ${p.name} belum ditetapkan.`, { key: item.key }));
      lines.push({
        key: item.key,
        type: "product",
        ref: p.sku,
        label: p.name,
        detail: `${p.weightG} g`,
        image: p.image,
        qty: item.qty,
        unitPrice: p.price,
        regularUnitPrice: p.price,
        lineTotal: p.price == null ? null : p.price * item.qty,
        packs: { [p.sku]: 1 },
        composition: null,
      });
    } else {
      const b = catalog.bundlesByCode[item.bundle];
      const c = b?.compositions.find((x) => x.id === item.comp);
      if (!b || !b.enabled) {
        issues.push(issue("unknown_bundle", "Bundling tidak tersedia.", { key: item.key }));
        continue;
      }
      if (!c || !c.sellable) {
        issues.push(issue("invalid_composition", "Komposisi bundling tidak valid atau tidak tersedia.", { key: item.key }));
        continue;
      }
      if (c.price == null) issues.push(issue("not_priced", `Harga ${b.name} belum ditetapkan.`, { key: item.key }));
      lines.push({
        key: item.key,
        type: "bundle",
        ref: b.code,
        comp: c.id,
        label: b.name,
        detail: c.label,
        image: null,
        qty: item.qty,
        unitPrice: c.price,
        regularUnitPrice: c.regularPrice,
        lineTotal: c.price == null ? null : c.price * item.qty,
        packs: { ...c.items },
        composition: Object.entries(c.items).map(([sku, qty]) => ({ sku, name: catalog.productsBySku[sku].name, qty })),
      });
    }
  }

  const needs = requirementsOf(lines);
  for (const [sku, n] of Object.entries(needs)) {
    const available = catalog.productsBySku[sku]?.available ?? 0;
    if (n > available) {
      const name = catalog.productsBySku[sku]?.name ?? sku;
      issues.push(issue("insufficient_stock", available > 0 ? `Stok ${name} tinggal ${available} pack.` : `Stok ${name} habis.`, { sku, available, requested: n }));
    }
  }
  const packs = Object.values(needs).reduce((a, n) => a + n, 0);
  if (packs > settings.max_packs_per_order) issues.push(issue("max_packs_exceeded", `Maksimal ${settings.max_packs_per_order} pack per pesanan. Hubungi kami untuk pesanan besar.`));

  const priced = lines.length > 0 && lines.every((l) => l.lineTotal != null);
  const subtotal = priced ? lines.reduce((a, l) => a + l.lineTotal, 0) : null;
  const bundleSavings = priced ? lines.reduce((a, l) => a + (l.type === "bundle" && l.regularUnitPrice != null && l.regularUnitPrice > l.unitPrice ? (l.regularUnitPrice - l.unitPrice) * l.qty : 0), 0) : 0;
  const regularSubtotal = priced ? subtotal + bundleSavings : null;

  // Shipping
  const dest = input?.destination;
  let options = [];
  let selected = null;
  if (priced && dest?.province) {
    options = shipping.optionsFor(db, dest, packs, { subtotal, freeShippingMin: settings.free_shipping_min });
    if (options.length === 0) issues.push(warn("shipping_unavailable", "Belum ada tarif pengiriman ke tujuan ini. Hubungi kami lewat WhatsApp."));
    selected = options.find((o) => o.id === Number(input?.shippingRateId)) ?? null;
  }

  // Discount
  let discount = null;
  if (priced && input?.discountCode) {
    const result = discounts.evaluate(db, input.discountCode, { subtotal, shippingFee: selected?.fee ?? null, now });
    discount = result.ok ? { ok: true, code: result.code, type: result.type, amount: result.amount, shippingDiscount: result.shippingDiscount, description: result.description } : { ok: false, reason: result.reason, code: String(input.discountCode).trim().toUpperCase() };
    if (!result.ok) issues.push(warn("discount_invalid", result.reason));
  }
  const discountAmount = discount?.ok ? discount.amount : 0;
  const shippingDiscount = discount?.ok ? discount.shippingDiscount : 0;
  const shippingFee = selected ? Math.max(0, selected.fee - shippingDiscount) : null;
  const serviceFee = settings.service_fee ?? 0;
  const total = priced && shippingFee != null ? subtotal - discountAmount + shippingFee + serviceFee : null;

  const hasError = issues.some((i) => i.severity === "error");
  if (!orderingOpen) issues.push(issue("ordering_closed", "Pemesanan langsung belum dibuka. Silakan pesan lewat Shopee atau TikTok Shop, atau hubungi kami lewat WhatsApp."));
  return {
    orderingOpen: Boolean(orderingOpen),
    canCheckout: Boolean(orderingOpen) && !hasError && priced && selected != null && total != null && lines.length > 0,
    lines,
    packs,
    subtotal,
    regularSubtotal,
    bundleSavings,
    discount,
    discountAmount,
    shipping: { options, selectedId: selected?.id ?? null, selected, fee: shippingFee, freeShippingMin: settings.free_shipping_min },
    serviceFee,
    total,
    totalBeforeShipping: priced ? subtotal - discountAmount + serviceFee : null,
    issues,
    needs,
  };
}

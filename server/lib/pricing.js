// Pure pricing rules (no database, no clock), so they can be tested exhaustively.
// Money is integer rupiah. A price of null means "the owner has not set it", and nothing is ever guessed.

/** Sum of the packs in one composition at the individual prices, or null when any price is missing. */
export function regularCompositionPrice(comp, productsBySku) {
  let total = 0;
  for (const [sku, qty] of Object.entries(comp.items)) {
    const product = productsBySku[sku];
    if (!product || product.price == null) return null;
    total += product.price * qty;
  }
  return total;
}

/**
 * The bundle price for one composition.
 *  1. A fixed bundle price wins.
 *  2. Otherwise a percentage or amount discount off the regular price.
 *  3. Otherwise null: the bundle is not priced and cannot be bought.
 * A configuration that would make the price zero or negative is treated as "not priced".
 */
export function bundlePriceFor(bundle, regular) {
  if (bundle.price != null) return bundle.price;
  if (bundle.discountType && bundle.discountValue != null && regular != null) {
    const off = bundle.discountType === "percent" ? Math.round((regular * Math.min(100, bundle.discountValue)) / 100) : bundle.discountValue;
    const price = regular - off;
    return price > 0 ? price : null;
  }
  return null;
}

export const savingsOf = (regular, price) => (regular != null && price != null && regular > price ? regular - price : 0);

/** Total packs a composition contains. */
export const packsIn = (comp) => Object.values(comp.items).reduce((a, n) => a + n, 0);

/** Is this composition valid for its bundle? (exactly the bundle size, only known products, whole positive numbers) */
export function compositionProblem(bundle, comp, productsBySku) {
  const total = packsIn(comp);
  if (total !== bundle.totalPacks) return `Komposisi ${comp.id} berisi ${total} pack, seharusnya ${bundle.totalPacks}.`;
  for (const [sku, qty] of Object.entries(comp.items)) {
    if (!productsBySku[sku]) return `Komposisi ${comp.id} memuat produk yang tidak ada: ${sku}.`;
    if (!Number.isInteger(qty) || qty < 1) return `Komposisi ${comp.id} memuat jumlah yang tidak valid untuk ${sku}.`;
  }
  return null;
}

export const formatRupiah = (n) => (n == null ? "" : `Rp ${Math.round(n).toLocaleString("id-ID")}`);

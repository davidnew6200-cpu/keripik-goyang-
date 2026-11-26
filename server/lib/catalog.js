// Reads products, stock and bundles from the database and attaches the computed prices.
import { regularCompositionPrice, bundlePriceFor, savingsOf, packsIn, compositionProblem } from "./pricing.js";

export const LOW_STOCK_AT = 10;

export function loadCatalog(db) {
  const stock = new Map(db.prepare("SELECT sku, on_hand, reserved FROM stock").all().map((r) => [r.sku, r]));
  const products = db
    .prepare("SELECT * FROM products ORDER BY sort, sku")
    .all()
    .map((r) => {
      const s = stock.get(r.sku) ?? { on_hand: 0, reserved: 0 };
      const available = s.on_hand - s.reserved;
      return {
        sku: r.sku,
        name: r.name,
        flavor: r.flavor,
        tagline: r.tagline,
        description: r.description,
        weightG: r.weight_g,
        image: r.image,
        price: r.price,
        enabled: Boolean(r.enabled),
        maxPerOrder: r.max_per_order,
        onHand: s.on_hand,
        reserved: s.reserved,
        available,
      };
    });
  const productsBySku = Object.fromEntries(products.map((p) => [p.sku, p]));

  const comps = db.prepare("SELECT * FROM bundle_compositions ORDER BY bundle_code, sort, comp_id").all();
  const items = db.prepare("SELECT * FROM bundle_composition_items").all();
  const bundles = db
    .prepare("SELECT * FROM bundles ORDER BY sort, code")
    .all()
    .map((b) => {
      const bundle = {
        code: b.code,
        name: b.name,
        description: b.description,
        totalPacks: b.total_packs,
        price: b.price,
        discountType: b.discount_type,
        discountValue: b.discount_value,
        enabled: Boolean(b.enabled),
      };
      bundle.compositions = comps
        .filter((c) => c.bundle_code === b.code)
        .map((c) => {
          const comp = {
            id: c.comp_id,
            label: c.label,
            enabled: Boolean(c.enabled),
            items: Object.fromEntries(items.filter((i) => i.bundle_code === b.code && i.comp_id === c.comp_id).map((i) => [i.sku, i.qty])),
          };
          comp.packs = packsIn(comp);
          comp.problem = compositionProblem(bundle, comp, productsBySku);
          // A bundle cannot be sold while one of its products is switched off. That is the owner's choice, not a
          // configuration error, so it is kept apart from `problem` (which closes the shop through the go-live checks).
          comp.disabledProducts = Object.keys(comp.items).filter((sku) => productsBySku[sku] && !productsBySku[sku].enabled);
          comp.sellable = comp.enabled && !comp.problem && comp.disabledProducts.length === 0;
          comp.regularPrice = regularCompositionPrice(comp, productsBySku);
          comp.price = bundlePriceFor(bundle, comp.regularPrice);
          comp.savings = savingsOf(comp.regularPrice, comp.price);
          // How many of this composition can be sold right now, limited by the scarcest product.
          comp.maxQty = Math.max(0, Math.min(...Object.entries(comp.items).map(([sku, qty]) => Math.floor(Math.max(0, productsBySku[sku]?.available ?? 0) / qty))));
          return comp;
        });
      return bundle;
    });
  const bundlesByCode = Object.fromEntries(bundles.map((b) => [b.code, b]));
  return { products, productsBySku, bundles, bundlesByCode };
}

/** What a shopper may see: no exact stock numbers, only a level. */
export function publicCatalog(catalog) {
  const level = (n) => (n <= 0 ? "out" : n <= LOW_STOCK_AT ? "low" : "in");
  return {
    products: catalog.products
      .filter((p) => p.enabled)
      .map((p) => ({
        sku: p.sku,
        name: p.name,
        flavor: p.flavor,
        tagline: p.tagline,
        description: p.description,
        weightG: p.weightG,
        image: p.image,
        price: p.price,
        stock: level(p.available),
        maxQty: Math.max(0, Math.min(p.available, p.maxPerOrder)),
      })),
    bundles: catalog.bundles
      .filter((b) => b.enabled)
      .map((b) => {
        const compositions = b.compositions
          .filter((c) => c.sellable)
          .map((c) => ({
            id: c.id,
            label: c.label,
            items: Object.entries(c.items).map(([sku, qty]) => ({ sku, name: catalog.productsBySku[sku].name, qty })),
            regularPrice: c.regularPrice,
            price: c.price,
            savings: c.savings,
            stock: level(c.maxQty),
            maxQty: Math.min(c.maxQty, 20),
          }));
        return { code: b.code, name: b.name, description: b.description, totalPacks: b.totalPacks, compositions };
      })
      .filter((b) => b.compositions.length > 0),
  };
}

// Owner-managed shipping rates. No courier API is connected, so nothing here is a live courier price: every figure
// is one the owner typed into the dashboard. With no matching rate, the customer simply cannot pick shipping.
//
// A rate row says: for this province (or "*" for everywhere), optionally only for cities whose name contains `city`,
// shipping with this courier service costs base_fee for up to base_packs packs, plus extra_fee for each pack beyond that.
import * as V from "./validate.js";
import { badRequest } from "./errors.js";

const norm = (s) => String(s ?? "").toLowerCase().replace(/\s+/g, " ").trim();

const specificity = (rate) => (rate.city ? 3 : rate.province !== "*" ? 2 : 1);

export function rateFee(rate, packs) {
  return rate.base_fee + Math.max(0, packs - rate.base_packs) * rate.extra_fee;
}

const etaText = (min, max) => {
  if (min == null && max == null) return null;
  if (min != null && max != null && min !== max) return `${min}-${max} hari`;
  return `${min ?? max} hari`;
};

/** Shipping options for a destination. subtotal is used for the owner's free-shipping threshold. */
export function optionsFor(db, destination, packs, { subtotal = 0, freeShippingMin = null } = {}) {
  const province = destination?.province;
  const city = norm(destination?.city);
  if (!province) return [];
  const rates = db.prepare("SELECT * FROM shipping_rates WHERE enabled = 1 AND (province = ? OR province = '*')").all(province);
  const matching = rates.filter((r) => !r.city || (city && city.includes(norm(r.city))));
  // For each courier service keep only the most specific rate.
  const best = new Map();
  for (const rate of matching) {
    const key = `${norm(rate.courier)}|${norm(rate.service)}`;
    const current = best.get(key);
    if (!current || specificity(rate) > specificity(current)) best.set(key, rate);
  }
  const free = freeShippingMin != null && subtotal >= freeShippingMin;
  return [...best.values()]
    .map((rate) => {
      const fee = rateFee(rate, packs);
      return {
        id: rate.id,
        label: `${rate.courier} ${rate.service}`.trim(),
        courier: rate.courier,
        service: rate.service,
        fee: free ? 0 : fee,
        regularFee: fee,
        free,
        eta: etaText(rate.eta_min_days, rate.eta_max_days),
      };
    })
    .sort((a, b) => a.fee - b.fee || a.label.localeCompare(b.label));
}

export function listRates(db) {
  return db.prepare("SELECT * FROM shipping_rates ORDER BY province, city, courier, service").all();
}

/** Validates the body of an admin "create or update a rate" request. */
export function validateRate(body) {
  const b = V.obj(body, "rate");
  const province = b.province === "*" ? "*" : V.province(b.province);
  const etaMin = V.int(b.etaMinDays, "etaMinDays", { min: 0, max: 60, optional: true });
  const etaMax = V.int(b.etaMaxDays, "etaMaxDays", { min: 0, max: 60, optional: true });
  if (etaMin != null && etaMax != null && etaMax < etaMin) throw badRequest("invalid_field", "Estimasi maksimum tidak boleh lebih kecil dari minimum.", { field: "etaMaxDays" });
  return {
    courier: V.str(b.courier, "courier", { max: 40, label: "Kurir" }),
    service: V.str(b.service, "service", { max: 40, label: "Layanan" }),
    province,
    city: V.str(b.city, "city", { max: 60, optional: true, label: "Kota" }),
    base_fee: V.int(b.baseFee, "baseFee", { min: 0, max: 10_000_000, label: "Biaya dasar" }),
    base_packs: V.int(b.basePacks ?? 1, "basePacks", { min: 1, max: 100, label: "Pack dalam biaya dasar" }),
    extra_fee: V.int(b.extraFee ?? 0, "extraFee", { min: 0, max: 10_000_000, label: "Biaya per pack tambahan" }),
    eta_min_days: etaMin,
    eta_max_days: etaMax,
    enabled: V.bool(b.enabled ?? true, "enabled") ? 1 : 0,
  };
}

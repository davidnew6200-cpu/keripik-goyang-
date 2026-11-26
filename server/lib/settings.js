// Owner-editable settings, stored as JSON in the database. Every key has a type, limits and a default.
// Business facts the owner has not supplied default to EMPTY (null), never to a guess.
import { badRequest } from "./errors.js";
import * as V from "./validate.js";

export const PAYMENT_METHOD_IDS = ["qris", "bca_va", "bni_va", "bri_va", "manual_transfer"];

const url = (v, f) => {
  const s = V.str(v, f, { max: 300, optional: true, label: f });
  if (s === null) return null;
  if (!/^https:\/\/[^\s]+$/.test(s)) throw badRequest("invalid_field", `${f} harus berupa alamat https://.`, { field: f });
  return s;
};

// type: how it is validated. null default = "not supplied yet".
export const SETTINGS = {
  store_name: { type: "str", max: 80, default: "Keripik Goyang", required: true },
  legal_name: { type: "str", max: 120, default: null },
  address: { type: "text", max: 400, default: null },
  email: { type: "email", default: null },
  phone: { type: "phone", default: null },
  whatsapp: { type: "phone", default: "6285235794884", required: true },
  business_hours: { type: "str", max: 120, default: null },
  certifications: { type: "text", max: 600, default: null },
  shopee_url: { type: "url", default: "https://s.shopee.co.id/5fpBb0Cww1" },
  tiktokshop_url: { type: "url", default: "https://vt.tiktok.com/ZSbyaGMgj/?page=Mall" },

  ordering_enabled: { type: "bool", default: false },
  payment_methods: { type: "methods", default: Object.fromEntries(PAYMENT_METHOD_IDS.map((id) => [id, false])) },
  bank_name: { type: "str", max: 60, default: "BCA" },
  bank_account_number: { type: "str", max: 30, pattern: /^[\d\- ]{5,30}$/, default: null },
  bank_account_holder: { type: "str", max: 80, default: null },

  expiry_qris_min: { type: "int", min: 5, max: 1440, default: 30 },
  expiry_va_min: { type: "int", min: 15, max: 4320, default: 1440 },
  expiry_manual_min: { type: "int", min: 60, max: 4320, default: 1440 },
  order_max_hours: { type: "int", min: 1, max: 72, default: 24 },

  free_shipping_min: { type: "int", min: 1000, max: 100_000_000, default: null },
  service_fee: { type: "int", min: 0, max: 1_000_000, default: 0 },
  max_packs_per_order: { type: "int", min: 1, max: 500, default: 60 },

  shipping_origin: { type: "str", max: 100, default: null },
  processing_time: { type: "str", max: 200, default: null },
  return_window_days: { type: "int", min: 0, max: 60, default: null },
  damage_report_hours: { type: "int", min: 1, max: 720, default: null },
  refund_policy: { type: "text", max: 1500, default: null },
  return_conditions: { type: "text", max: 1500, default: null },
  data_retention: { type: "text", max: 400, default: null }, // how long customer data is kept (privacy policy, UU PDP)
  policies_approved: { type: "bool", default: false },
  policies_updated: { type: "str", max: 40, default: null },
};

function validateOne(key, spec, value) {
  const optional = spec.default === null && !spec.required;
  switch (spec.type) {
    case "str":
      return V.str(value, key, { max: spec.max, optional, pattern: spec.pattern, label: key });
    case "text":
      return V.str(value, key, { max: spec.max, optional: true, label: key });
    case "email":
      return V.email(value, key, { optional: true });
    case "phone":
      return V.phone(value, key, { optional, label: key });
    case "url":
      return url(value, key);
    case "int":
      return V.int(value, key, { min: spec.min, max: spec.max, optional: spec.default === null });
    case "bool":
      return V.bool(value, key);
    case "methods": {
      const o = V.obj(value, key);
      const out = {};
      for (const id of PAYMENT_METHOD_IDS) out[id] = o[id] === undefined ? false : V.bool(o[id], `${key}.${id}`);
      for (const extra of Object.keys(o)) if (!PAYMENT_METHOD_IDS.includes(extra)) throw badRequest("invalid_field", `Metode pembayaran tidak dikenal: ${extra}`, { field: key });
      return out;
    }
    default:
      throw new Error(`Unknown setting type ${spec.type}`);
  }
}

export function getSettings(db) {
  const stored = Object.fromEntries(db.prepare("SELECT key, value FROM settings").all().map((r) => [r.key, JSON.parse(r.value)]));
  const out = {};
  for (const [key, spec] of Object.entries(SETTINGS)) out[key] = key in stored ? stored[key] : spec.default;
  return out;
}

/** Validates and saves a partial update. Returns the full, updated settings. */
export function setSettings(db, patch, now = new Date()) {
  const body = V.obj(patch, "settings");
  const clean = {};
  for (const [key, value] of Object.entries(body)) {
    const spec = SETTINGS[key];
    if (!spec) throw badRequest("unknown_setting", `Pengaturan tidak dikenal: ${key}`, { field: key });
    clean[key] = validateOne(key, spec, value);
  }
  const save = db.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at");
  const at = now.toISOString();
  for (const [key, value] of Object.entries(clean)) save.run(key, JSON.stringify(value), at);
  return { settings: getSettings(db), changed: Object.keys(clean) };
}

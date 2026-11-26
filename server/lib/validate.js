// Small, strict input validators. Every public and admin endpoint validates here, on the server;
// the browser's own checks are only for convenience.
import { badRequest } from "./errors.js";
import { isProvince } from "./regions.js";

const fail = (field, message) => badRequest("invalid_field", message, { field });

export function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function obj(value, field) {
  if (!isPlainObject(value)) throw fail(field, `${field} harus berupa objek.`);
  return value;
}

export function str(value, field, { min = 1, max = 200, optional = false, pattern, label = field } = {}) {
  if (value === undefined || value === null || value === "") {
    if (optional) return null;
    throw fail(field, `${label} wajib diisi.`);
  }
  if (typeof value !== "string") throw fail(field, `${label} tidak valid.`);
  // Remove control characters, then trim.
  const text = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trim();
  if (text.length === 0) {
    if (optional) return null;
    throw fail(field, `${label} wajib diisi.`);
  }
  if (text.length < min) throw fail(field, `${label} terlalu pendek (minimal ${min} karakter).`);
  if (text.length > max) throw fail(field, `${label} terlalu panjang (maksimal ${max} karakter).`);
  if (pattern && !pattern.test(text)) throw fail(field, `${label} tidak valid.`);
  return text;
}

export function int(value, field, { min = 0, max = 2_000_000_000, optional = false, label = field } = {}) {
  if (value === undefined || value === null || value === "") {
    if (optional) return null;
    throw fail(field, `${label} wajib diisi.`);
  }
  const n = typeof value === "string" && /^-?\d+$/.test(value.trim()) ? Number(value.trim()) : value;
  if (typeof n !== "number" || !Number.isInteger(n)) throw fail(field, `${label} harus berupa bilangan bulat.`);
  if (n < min) throw fail(field, `${label} minimal ${min}.`);
  if (n > max) throw fail(field, `${label} maksimal ${max}.`);
  return n;
}

export function bool(value, field, { optional = false } = {}) {
  if (value === undefined || value === null) {
    if (optional) return null;
    throw fail(field, `${field} wajib diisi.`);
  }
  if (typeof value !== "boolean") throw fail(field, `${field} harus benar atau salah.`);
  return value;
}

export function oneOf(value, field, allowed, { optional = false } = {}) {
  if ((value === undefined || value === null || value === "") && optional) return null;
  if (!allowed.includes(value)) throw fail(field, `${field} tidak valid.`);
  return value;
}

/** Indonesian mobile number to the form 62xxxxxxxxxx (digits only). */
export function phone(value, field = "phone", { label = "Nomor WhatsApp", optional = false } = {}) {
  const raw = str(value, field, { min: 6, max: 24, optional, label });
  if (raw === null) return null;
  let digits = raw.replace(/[^\d+]/g, "");
  if (digits.startsWith("+")) digits = digits.slice(1);
  if (digits.includes("+")) throw fail(field, `${label} tidak valid.`);
  if (digits.startsWith("0")) digits = `62${digits.slice(1)}`;
  else if (digits.startsWith("8")) digits = `62${digits}`;
  if (!/^62\d{8,13}$/.test(digits)) throw fail(field, `${label} tidak valid. Contoh: 0812 3456 7890.`);
  if (!digits.startsWith("628")) throw fail(field, `${label} harus nomor seluler Indonesia (diawali 08).`);
  return digits;
}

export function email(value, field = "email", { optional = true, label = "E-mail" } = {}) {
  const raw = str(value, field, { min: 5, max: 254, optional, label });
  if (raw === null) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(raw)) throw fail(field, `${label} tidak valid.`);
  return raw.toLowerCase();
}

export function postalCode(value, field = "postalCode") {
  return str(value, field, { min: 5, max: 5, pattern: /^\d{5}$/, label: "Kode pos" });
}

export function province(value, field = "province") {
  const text = str(value, field, { max: 60, label: "Provinsi" });
  if (!isProvince(text)) throw fail(field, "Provinsi tidak dikenal. Pilih dari daftar.");
  return text;
}

export function array(value, field, { min = 0, max = 100 } = {}) {
  if (!Array.isArray(value)) throw fail(field, `${field} harus berupa daftar.`);
  if (value.length < min) throw fail(field, `${field} minimal ${min} item.`);
  if (value.length > max) throw fail(field, `${field} maksimal ${max} item.`);
  return value;
}

/** Escapes text for safe use inside HTML. */
export const escapeHtml = (value) =>
  String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

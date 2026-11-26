// Admin authentication: scrypt password hashes, random session tokens stored only as hashes, CSRF tokens,
// lockout after repeated failures, and an audit trail. There is no default account: the first one is created from the
// command line (npm run create-admin).
import crypto from "node:crypto";
import { promisify } from "node:util";
import { ApiError, badRequest, conflict, forbidden, unauthorized } from "./errors.js";

const scrypt = promisify(crypto.scrypt);
const COST = { N: 16384, r: 8, p: 1 };
const KEYLEN = 32;

export const SESSION_COOKIE = "kg_admin";
/** In production the cookie carries the __Host- prefix: browsers then accept it only if it is Secure, has Path=/ and no Domain,
 *  so a sibling subdomain cannot plant a cookie of the same name ("cookie tossing"). It needs HTTPS, so development keeps the plain name. */
export const sessionCookieName = (production) => (production ? `__Host-${SESSION_COOKIE}` : SESSION_COOKIE);
export const SESSION_IDLE_MS = 8 * 3_600_000;
export const SESSION_ABSOLUTE_MS = 24 * 3_600_000;
const MAX_FAILURES = 5;
const LOCK_MS = 15 * 60_000;

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(password, salt, KEYLEN, COST);
  return `scrypt$${COST.N}$${COST.r}$${COST.p}$${salt.toString("base64")}$${hash.toString("base64")}`;
}

export async function verifyPassword(password, stored) {
  const [alg, N, r, p, saltB64, hashB64] = String(stored).split("$");
  if (alg !== "scrypt" || !saltB64 || !hashB64) return false;
  const expected = Buffer.from(hashB64, "base64");
  const actual = await scrypt(password, Buffer.from(saltB64, "base64"), expected.length, { N: Number(N), r: Number(r), p: Number(p) });
  return crypto.timingSafeEqual(actual, expected);
}

// Used to spend the same time when a username does not exist, so login timing does not reveal valid usernames.
let dummyHash;
const dummy = async () => (dummyHash ??= await hashPassword("not-a-real-password"));

const COMMON = new Set(["password", "password1", "123456789", "1234567890", "qwertyuiop", "keripikgoyang", "goyangkeripik", "admin12345", "letmein123"]);
/** Returns a message if the password is too weak, otherwise null. */
export function passwordProblem(password, username = "") {
  if (typeof password !== "string") return "Kata sandi tidak valid.";
  if (password.length < 10) return "Kata sandi minimal 10 karakter.";
  if (password.length > 128) return "Kata sandi maksimal 128 karakter.";
  if (/^(.)\1+$/.test(password)) return "Kata sandi terlalu mudah ditebak.";
  if (COMMON.has(password.toLowerCase())) return "Kata sandi terlalu umum.";
  if (username && password.toLowerCase().includes(username.toLowerCase())) return "Kata sandi tidak boleh memuat nama pengguna.";
  if (!/[a-zA-Z]/.test(password) || !/[0-9\W_]/.test(password)) return "Gunakan kombinasi huruf dan angka atau simbol.";
  return null;
}

export async function createAdmin(db, { username, password, role = "owner" }, now = new Date()) {
  const name = String(username ?? "").trim().toLowerCase();
  if (!/^[a-z0-9._-]{3,40}$/.test(name)) throw badRequest("invalid_field", "Nama pengguna 3-40 karakter: huruf kecil, angka, titik, garis bawah atau tanda hubung.", { field: "username" });
  const problem = passwordProblem(password, name);
  if (problem) throw badRequest("weak_password", problem, { field: "password" });
  if (!["owner", "staff"].includes(role)) throw badRequest("invalid_field", "Peran tidak valid.", { field: "role" });
  const hash = await hashPassword(password);
  try {
    db.prepare("INSERT INTO admin_users (username, password_hash, role, created_at) VALUES (?, ?, ?, ?)").run(name, hash, role, now.toISOString());
  } catch (error) {
    if (/UNIQUE/i.test(String(error?.message))) throw conflict("duplicate", "Nama pengguna ini sudah dipakai.", { field: "username" });
    throw error;
  }
  return name;
}

export async function setPassword(db, username, password) {
  const name = String(username).trim().toLowerCase();
  const problem = passwordProblem(password, name);
  if (problem) throw badRequest("weak_password", problem, { field: "password" });
  const res = db.prepare("UPDATE admin_users SET password_hash = ?, failed_attempts = 0, locked_until = NULL WHERE username = ?").run(await hashPassword(password), name);
  if (res.changes === 0) throw badRequest("unknown_user", "Pengguna tidak ditemukan.");
  db.prepare("DELETE FROM admin_sessions WHERE user_id = (SELECT id FROM admin_users WHERE username = ?)").run(name);
}

const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");

/** Checks the credentials and opens a session. The same message is returned for every kind of failure. */
export async function login(db, username, password, ip, now) {
  const generic = () => unauthorized("Nama pengguna atau kata sandi salah.");
  const user = typeof username === "string" ? db.prepare("SELECT * FROM admin_users WHERE username = ?").get(username.trim().toLowerCase()) : null;
  if (!user || user.disabled || typeof password !== "string") {
    await verifyPassword(String(password ?? ""), await dummy());
    throw generic();
  }
  if (user.locked_until && now.toISOString() < user.locked_until) throw new ApiError(429, "account_locked", "Terlalu banyak percobaan gagal. Akun dikunci sementara, coba lagi dalam 15 menit.");
  if (!(await verifyPassword(password, user.password_hash))) {
    const failures = user.failed_attempts + 1;
    if (failures >= MAX_FAILURES) db.prepare("UPDATE admin_users SET failed_attempts = 0, locked_until = ? WHERE id = ?").run(new Date(now.getTime() + LOCK_MS).toISOString(), user.id);
    else db.prepare("UPDATE admin_users SET failed_attempts = ? WHERE id = ?").run(failures, user.id);
    throw generic();
  }
  db.prepare("UPDATE admin_users SET failed_attempts = 0, locked_until = NULL, last_login_at = ? WHERE id = ?").run(now.toISOString(), user.id);

  const token = crypto.randomBytes(32).toString("base64url");
  const csrf = crypto.randomBytes(24).toString("base64url");
  const at = now.toISOString();
  db.prepare("INSERT INTO admin_sessions (token_hash, user_id, csrf, created_at, last_seen_at, expires_at, ip) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    sha256(token), user.id, csrf, at, at, new Date(now.getTime() + SESSION_ABSOLUTE_MS).toISOString(), ip,
  );
  return { token, csrf, user: { id: user.id, username: user.username, role: user.role } };
}

export function loadSession(db, token, now) {
  if (typeof token !== "string" || token.length < 20 || token.length > 100) return null;
  const hash = sha256(token);
  const row = db
    .prepare("SELECT s.*, u.username, u.role, u.disabled FROM admin_sessions s JOIN admin_users u ON u.id = s.user_id WHERE s.token_hash = ?")
    .get(hash);
  if (!row) return null;
  const t = now.getTime();
  if (row.disabled || t > Date.parse(row.expires_at) || t - Date.parse(row.last_seen_at) > SESSION_IDLE_MS) {
    db.prepare("DELETE FROM admin_sessions WHERE token_hash = ?").run(hash);
    return null;
  }
  if (t - Date.parse(row.last_seen_at) > 60_000) db.prepare("UPDATE admin_sessions SET last_seen_at = ? WHERE token_hash = ?").run(now.toISOString(), hash);
  return { user: { id: row.user_id, username: row.username, role: row.role }, csrf: row.csrf };
}

export const destroySession = (db, token) => token && db.prepare("DELETE FROM admin_sessions WHERE token_hash = ?").run(sha256(token));
export const purgeExpiredSessions = (db, now) => db.prepare("DELETE FROM admin_sessions WHERE expires_at < ?").run(now.toISOString());

export function csrfOk(session, header) {
  if (typeof header !== "string") return false;
  const a = Buffer.from(session.csrf);
  const b = Buffer.from(header);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function requireRole(session, role) {
  if (role === "owner" && session.user.role !== "owner") throw forbidden("Hanya pemilik yang dapat melakukan tindakan ini.");
}

export function audit(db, admin, action, entity, entityId, detail, now = new Date()) {
  db.prepare("INSERT INTO audit_log (at, admin_id, username, action, entity, entity_id, detail) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    now.toISOString(), admin?.id ?? null, admin?.username ?? "system", action, entity ?? null, entityId == null ? null : String(entityId), detail ? JSON.stringify(detail).slice(0, 4000) : null,
  );
}

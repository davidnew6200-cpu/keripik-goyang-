// Stock handling. Stock lives per product variant. The life of a unit:
//   reserve  (order created)  -> reserved += n
//   commit   (payment confirmed) -> on_hand -= n, reserved -= n          (the unit has been sold)
//   release  (order cancelled or expired before payment) -> reserved -= n  (the unit is available again)
//   restock  (a paid order is cancelled or refunded and the owner chooses to put the packs back) -> on_hand += n
// The database also enforces on_hand >= 0, reserved >= 0 and reserved <= on_hand, so a bug cannot oversell.
// Every function must run inside tx() so a failure leaves nothing half-changed.
import { conflict } from "./errors.js";

function move(db, sku, dOnHand, dReserved, reason, orderId, adminId, note, at) {
  db.prepare("INSERT INTO stock_movements (at, sku, d_on_hand, d_reserved, reason, order_id, admin_id, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(at, sku, dOnHand, dReserved, reason, orderId ?? null, adminId ?? null, note ?? null);
}

/** Sums the packs a list of priced lines needs per product. */
export function requirementsOf(lines) {
  const need = {};
  for (const line of lines) for (const [sku, perUnit] of Object.entries(line.packs)) need[sku] = (need[sku] ?? 0) + perUnit * line.qty;
  return need;
}

export function reserve(db, need, orderId, at) {
  for (const [sku, n] of Object.entries(need)) {
    const res = db.prepare("UPDATE stock SET reserved = reserved + ?, updated_at = ? WHERE sku = ? AND on_hand - reserved >= ?").run(n, at, sku, n);
    if (res.changes === 0) throw conflict("insufficient_stock", `Stok ${sku} tidak mencukupi.`, { sku });
    move(db, sku, 0, n, "reserve", orderId, null, null, at);
  }
}

export function release(db, need, orderId, at, reason = "release") {
  for (const [sku, n] of Object.entries(need)) {
    const res = db.prepare("UPDATE stock SET reserved = reserved - ?, updated_at = ? WHERE sku = ? AND reserved >= ?").run(n, at, sku, n);
    if (res.changes === 0) throw new Error(`stock release underflow for ${sku}`);
    move(db, sku, 0, -n, reason, orderId, null, null, at);
  }
}

export function commit(db, need, orderId, at) {
  for (const [sku, n] of Object.entries(need)) {
    const res = db.prepare("UPDATE stock SET on_hand = on_hand - ?, reserved = reserved - ?, updated_at = ? WHERE sku = ? AND reserved >= ? AND on_hand >= ?").run(n, n, at, sku, n, n);
    if (res.changes === 0) throw new Error(`stock commit underflow for ${sku}`);
    move(db, sku, -n, -n, "sale", orderId, null, null, at);
  }
}

export function restock(db, need, orderId, at, adminId, note) {
  for (const [sku, n] of Object.entries(need)) {
    db.prepare("UPDATE stock SET on_hand = on_hand + ?, updated_at = ? WHERE sku = ?").run(n, at, sku);
    move(db, sku, n, 0, "restock", orderId, adminId, note, at);
  }
}

/** Owner correction: set the on-hand count (for example after a stock-take or a new batch). */
export function setOnHand(db, sku, onHand, adminId, note, at) {
  const row = db.prepare("SELECT on_hand, reserved FROM stock WHERE sku = ?").get(sku);
  if (!row) throw conflict("unknown_product", "Produk tidak ditemukan.");
  if (onHand < row.reserved) throw conflict("stock_below_reserved", `Stok tidak boleh di bawah ${row.reserved} pack yang sedang dipesan.`, { reserved: row.reserved });
  db.prepare("UPDATE stock SET on_hand = ?, updated_at = ? WHERE sku = ?").run(onHand, at, sku);
  move(db, sku, onHand - row.on_hand, 0, "adjust", null, adminId, note, at);
  return { before: row.on_hand, after: onHand };
}

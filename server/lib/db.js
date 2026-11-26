// SQLite through Node's built-in driver (no packages). One process owns the file; WAL mode keeps readers fast.
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { MIGRATIONS } from "./migrations.js";
import { SEED_PRODUCTS, SEED_BUNDLES } from "./seed.js";

const depth = new WeakMap();

export function openDb(file) {
  if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;");
  migrate(db);
  seed(db);
  return db;
}

function migrate(db) {
  db.exec("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL) STRICT");
  const row = db.prepare("SELECT MAX(version) AS v FROM schema_version").get();
  const current = row?.v ?? 0;
  for (const m of MIGRATIONS.filter((x) => x.version > current)) {
    tx(db, () => {
      db.exec(m.sql);
      db.prepare("INSERT INTO schema_version (version) VALUES (?)").run(m.version);
    });
  }
}

/**
 * Creates the two products and the bundle rules on first start. Prices, bundle prices and stock stay EMPTY:
 * the owner sets them in the dashboard. Existing rows are never overwritten, so the owner's changes survive restarts.
 */
function seed(db) {
  const now = new Date().toISOString();
  tx(db, () => {
    const addProduct = db.prepare(
      "INSERT OR IGNORE INTO products (sku, name, flavor, tagline, description, weight_g, image, price, enabled, max_per_order, sort) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 1, 50, ?)",
    );
    const addStock = db.prepare("INSERT OR IGNORE INTO stock (sku, on_hand, reserved, updated_at) VALUES (?, 0, 0, ?)");
    SEED_PRODUCTS.forEach((p, i) => {
      addProduct.run(p.sku, p.name, p.flavor, p.tagline, p.description, p.weightG, p.image, i);
      addStock.run(p.sku, now);
    });
    const addBundle = db.prepare("INSERT OR IGNORE INTO bundles (code, name, description, total_packs, enabled, sort) VALUES (?, ?, ?, ?, 1, ?)");
    const addComp = db.prepare("INSERT OR IGNORE INTO bundle_compositions (bundle_code, comp_id, label, enabled, sort) VALUES (?, ?, ?, 1, ?)");
    const addItem = db.prepare("INSERT OR IGNORE INTO bundle_composition_items (bundle_code, comp_id, sku, qty) VALUES (?, ?, ?, ?)");
    SEED_BUNDLES.forEach((b, i) => {
      const sum = (c) => Object.values(c.items).reduce((a, n) => a + n, 0);
      for (const c of b.compositions) {
        if (sum(c) !== b.totalPacks) throw new Error(`Seed error: bundle ${b.code} composition ${c.id} has ${sum(c)} packs, expected ${b.totalPacks}.`);
      }
      addBundle.run(b.code, b.name, b.description, b.totalPacks, i);
      b.compositions.forEach((c, j) => {
        addComp.run(b.code, c.id, c.label, j);
        for (const [sku, qty] of Object.entries(c.items)) addItem.run(b.code, c.id, sku, qty);
      });
    });
  });
}

/** Runs fn inside one atomic transaction. fn must be synchronous (no await), so nothing can interleave. */
export function tx(db, fn) {
  const level = depth.get(db) ?? 0;
  if (level > 0) return fn(); // already inside a transaction
  db.exec("BEGIN IMMEDIATE");
  depth.set(db, 1);
  try {
    const result = fn();
    if (result && typeof result.then === "function") throw new Error("tx() callbacks must not be async.");
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* already rolled back */
    }
    throw error;
  } finally {
    depth.set(db, 0);
  }
}

let savepointCounter = 0;
/**
 * Runs fn as a step that can fail without undoing the surrounding transaction: if fn throws, everything it wrote is
 * rolled back (a SAVEPOINT) and the error is re-thrown for the caller to handle.
 */
export function attempt(db, fn) {
  const name = `sp_${++savepointCounter}`;
  db.exec(`SAVEPOINT ${name}`);
  try {
    const result = fn();
    db.exec(`RELEASE ${name}`);
    return result;
  } catch (error) {
    db.exec(`ROLLBACK TO ${name}`);
    db.exec(`RELEASE ${name}`);
    throw error;
  }
}

export const nowIso = (clock) => (clock ? clock.now() : new Date()).toISOString();

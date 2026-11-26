// The database schema. Money is stored as integer rupiah. Timestamps are ISO-8601 UTC text.
// Tables are STRICT so a wrong type is an error, not a silent conversion.
export const MIGRATIONS = [
  {
    version: 1,
    sql: `
CREATE TABLE settings (
  key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE products (
  sku TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  flavor TEXT NOT NULL,
  tagline TEXT,
  description TEXT,
  weight_g INTEGER NOT NULL,
  image TEXT,
  price INTEGER CHECK (price IS NULL OR price > 0),
  enabled INTEGER NOT NULL DEFAULT 1,
  max_per_order INTEGER NOT NULL DEFAULT 50,
  sort INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE stock (
  sku TEXT PRIMARY KEY REFERENCES products(sku),
  on_hand INTEGER NOT NULL DEFAULT 0 CHECK (on_hand >= 0),
  reserved INTEGER NOT NULL DEFAULT 0 CHECK (reserved >= 0),
  updated_at TEXT NOT NULL,
  CHECK (reserved <= on_hand)
) STRICT;

CREATE TABLE stock_movements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  sku TEXT NOT NULL,
  d_on_hand INTEGER NOT NULL,
  d_reserved INTEGER NOT NULL,
  reason TEXT NOT NULL,
  order_id INTEGER,
  admin_id INTEGER,
  note TEXT
) STRICT;

CREATE TABLE bundles (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  total_packs INTEGER NOT NULL CHECK (total_packs > 0),
  price INTEGER CHECK (price IS NULL OR price > 0),
  discount_type TEXT CHECK (discount_type IS NULL OR discount_type IN ('percent','amount')),
  discount_value INTEGER CHECK (discount_value IS NULL OR discount_value > 0),
  enabled INTEGER NOT NULL DEFAULT 1,
  sort INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE bundle_compositions (
  bundle_code TEXT NOT NULL REFERENCES bundles(code),
  comp_id TEXT NOT NULL,
  label TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  sort INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (bundle_code, comp_id)
) STRICT;

CREATE TABLE bundle_composition_items (
  bundle_code TEXT NOT NULL,
  comp_id TEXT NOT NULL,
  sku TEXT NOT NULL REFERENCES products(sku),
  qty INTEGER NOT NULL CHECK (qty > 0),
  PRIMARY KEY (bundle_code, comp_id, sku),
  FOREIGN KEY (bundle_code, comp_id) REFERENCES bundle_compositions(bundle_code, comp_id)
) STRICT;

CREATE TABLE shipping_rates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  courier TEXT NOT NULL,
  service TEXT NOT NULL,
  province TEXT NOT NULL,
  city TEXT,
  base_fee INTEGER NOT NULL CHECK (base_fee >= 0),
  base_packs INTEGER NOT NULL DEFAULT 1 CHECK (base_packs >= 1),
  extra_fee INTEGER NOT NULL DEFAULT 0 CHECK (extra_fee >= 0),
  eta_min_days INTEGER,
  eta_max_days INTEGER,
  enabled INTEGER NOT NULL DEFAULT 1
) STRICT;

CREATE TABLE discount_codes (
  code TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('percent','amount','free_shipping')),
  value INTEGER NOT NULL DEFAULT 0,
  max_discount INTEGER,
  min_subtotal INTEGER NOT NULL DEFAULT 0,
  max_uses INTEGER,
  uses INTEGER NOT NULL DEFAULT 0,
  starts_at TEXT,
  ends_at TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  description TEXT
) STRICT;

CREATE TABLE orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE,
  public_token TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL,
  attention TEXT,
  customer_name TEXT,
  customer_phone TEXT,
  customer_email TEXT,
  address_line TEXT,
  province TEXT,
  city TEXT,
  district TEXT,
  village TEXT,
  postal_code TEXT,
  delivery_notes TEXT,
  subtotal INTEGER NOT NULL,
  bundle_savings INTEGER NOT NULL DEFAULT 0,
  discount_code TEXT,
  discount_amount INTEGER NOT NULL DEFAULT 0,
  shipping_rate_id INTEGER,
  shipping_label TEXT,
  shipping_fee INTEGER NOT NULL DEFAULT 0,
  service_fee INTEGER NOT NULL DEFAULT 0,
  total INTEGER NOT NULL CHECK (total >= 0),
  payment_method TEXT,
  payment_expires_at TEXT,
  tracking_courier TEXT,
  tracking_number TEXT,
  admin_note TEXT,
  stock_state TEXT NOT NULL DEFAULT 'reserved',
  consent_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  paid_at TEXT,
  shipped_at TEXT,
  delivered_at TEXT,
  cancelled_at TEXT,
  cancel_reason TEXT,
  anonymized_at TEXT
) STRICT;

CREATE TABLE order_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id),
  line_type TEXT NOT NULL,
  ref_code TEXT NOT NULL,
  comp_id TEXT,
  label TEXT NOT NULL,
  detail TEXT,
  qty INTEGER NOT NULL CHECK (qty > 0),
  unit_price INTEGER NOT NULL,
  regular_unit_price INTEGER,
  line_total INTEGER NOT NULL,
  packs_json TEXT NOT NULL
) STRICT;

CREATE TABLE order_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id),
  at TEXT NOT NULL,
  type TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT,
  actor TEXT,
  note TEXT
) STRICT;

CREATE TABLE payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id),
  provider TEXT NOT NULL,
  method TEXT NOT NULL,
  gateway_order_id TEXT UNIQUE,
  gateway_transaction_id TEXT,
  amount INTEGER NOT NULL CHECK (amount >= 0),
  status TEXT NOT NULL,
  va_bank TEXT,
  va_number TEXT,
  qr_url TEXT,
  expires_at TEXT,
  last_checked_at TEXT,
  error TEXT,
  raw TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  paid_at TEXT
) STRICT;

CREATE TABLE payment_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  payment_id INTEGER,
  event_key TEXT NOT NULL UNIQUE,
  provider TEXT NOT NULL,
  payload TEXT NOT NULL,
  received_at TEXT NOT NULL,
  processed_at TEXT,
  result TEXT
) STRICT;

CREATE TABLE payment_proofs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id),
  payment_id INTEGER NOT NULL REFERENCES payments(id),
  file TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  uploaded_at TEXT NOT NULL,
  verdict TEXT NOT NULL DEFAULT 'pending' CHECK (verdict IN ('pending','approved','rejected')),
  verdict_by INTEGER,
  verdict_at TEXT,
  note TEXT
) STRICT;

CREATE TABLE admin_users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner','staff')),
  created_at TEXT NOT NULL,
  last_login_at TEXT,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  disabled INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE admin_sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES admin_users(id),
  csrf TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  ip TEXT
) STRICT;

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  admin_id INTEGER,
  username TEXT,
  action TEXT NOT NULL,
  entity TEXT,
  entity_id TEXT,
  detail TEXT
) STRICT;

CREATE INDEX idx_orders_status ON orders(status, created_at);
CREATE INDEX idx_orders_created ON orders(created_at);
CREATE INDEX idx_orders_phone ON orders(customer_phone);
CREATE INDEX idx_order_items_order ON order_items(order_id);
CREATE INDEX idx_order_events_order ON order_events(order_id);
CREATE INDEX idx_payments_order ON payments(order_id);
CREATE INDEX idx_payments_pending ON payments(status, expires_at);
CREATE INDEX idx_sessions_expiry ON admin_sessions(expires_at);
CREATE INDEX idx_audit_at ON audit_log(at);
`,
  },
];

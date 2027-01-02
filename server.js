import http from 'node:http';
import tls from 'node:tls';
import { networkInterfaces } from 'node:os';
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const PUBLIC = join(ROOT, 'public');
const PUBLIC_PREFIX = PUBLIC.endsWith(sep) ? PUBLIC : PUBLIC + sep;
const DEFAULT_DATA = join(ROOT, 'data');
let DATA = process.env.DATA_DIR ? normalize(process.env.DATA_DIR) : DEFAULT_DATA;
try {
  mkdirSync(DATA, { recursive: true });
} catch (err) {
  console.warn(`DATA_DIR "${DATA}" unavailable (${err.message}); falling back to ${DEFAULT_DATA}`);
  DATA = DEFAULT_DATA;
  mkdirSync(DATA, { recursive: true });
}
const DB_PATH = join(DATA, 'shopnex.db');
const digest = (value) => createHash('sha256').update(value).digest('hex');

const parseGithubRepo = (raw = '') => {
  const cleaned = String(raw).trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '');
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(cleaned) ? cleaned : '';
};
const CLOUD_REPO = parseGithubRepo(process.env.CLOUD_SYNC_GITHUB_REPO || '');
const CLOUD_TOKEN = (process.env.CLOUD_SYNC_GITHUB_TOKEN || '').trim();
const CLOUD_PATH = (process.env.CLOUD_SYNC_GITHUB_PATH || 'shopnex.db').trim().replace(/^\/+/, '') || 'shopnex.db';
const CLOUD_API_BASE = (process.env.CLOUD_SYNC_GITHUB_API_BASE || 'https://api.github.com').trim().replace(/\/+$/, '');
const cloudSyncEnabled = () => Boolean(CLOUD_REPO && CLOUD_TOKEN);

let cachedCloudSha = '';
let lastUploadedHash = '';
let lastSyncAt = '';
let lastSyncError = '';
let cloudRestored = false;
let dbDirty = false;
let syncTimer = null;
let syncQueue = Promise.resolve();

function ghHeaders(accept = 'application/vnd.github+json') {
  return {
    Authorization: `Bearer ${CLOUD_TOKEN}`,
    Accept: accept,
    'User-Agent': 'SHOPNEX-CloudSync/1.0',
    'X-GitHub-Api-Version': '2022-11-28',
  };
}

async function fetchCloudSha() {
  const url = `${CLOUD_API_BASE}/repos/${CLOUD_REPO}/contents/${CLOUD_PATH}`;
  const res = await fetch(url, { headers: ghHeaders('application/vnd.github+json'), signal: AbortSignal.timeout(12000) });
  if (res.status === 404) return '';
  if (!res.ok) throw new Error(`GitHub metadata error (${res.status})`);
  const meta = await res.json();
  return typeof meta?.sha === 'string' ? meta.sha : '';
}

async function restoreDbFromCloud() {
  if (!cloudSyncEnabled() || existsSync(DB_PATH)) return false;
  try {
    const url = `${CLOUD_API_BASE}/repos/${CLOUD_REPO}/contents/${CLOUD_PATH}`;
    const res = await fetch(url, { headers: ghHeaders('application/vnd.github.raw+json'), signal: AbortSignal.timeout(15000) });
    if (res.status === 404) {
      console.log('Cloud Sync: No remote backup yet — initializing fresh database.');
      return false;
    }
    if (!res.ok) throw new Error(`GitHub restore HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.subarray(0, 15).toString('utf8') !== 'SQLite format 3') {
      throw new Error('Remote backup is not a valid SQLite file.');
    }
    writeFileSync(DB_PATH, buf);
    lastUploadedHash = digest(buf);
    cachedCloudSha = await fetchCloudSha().catch(() => '');
    lastSyncAt = new Date().toISOString();
    lastSyncError = '';
    console.log(`Cloud Sync: Restored database (${buf.length} bytes) from ${CLOUD_REPO}/${CLOUD_PATH}`);
    return true;
  } catch (err) {
    lastSyncError = err.message;
    console.warn(`Cloud Sync restore warning: ${err.message}`);
    return false;
  }
}

cloudRestored = await restoreDbFromCloud();
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');

function getCloudSyncStatus() {
  return {
    enabled: cloudSyncEnabled(),
    repo: CLOUD_REPO || '',
    path: CLOUD_PATH,
    restored: cloudRestored,
    hasPersistentDisk: Boolean(process.env.DATA_DIR),
    lastSyncAt: lastSyncAt || '',
    lastSyncError: lastSyncError || '',
  };
}

async function uploadCloudSnapshot(buf, sha) {
  const url = `${CLOUD_API_BASE}/repos/${CLOUD_REPO}/contents/${CLOUD_PATH}`;
  return fetch(url, {
    method: 'PUT',
    headers: { ...ghHeaders('application/vnd.github+json'), 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(20000),
    body: JSON.stringify({
      message: `chore: auto-sync SHOPNEX DB (${new Date().toISOString()})`,
      content: buf.toString('base64'),
      ...(sha ? { sha } : {}),
    }),
  });
}

function pushDbToCloudNow() {
  if (!cloudSyncEnabled()) return Promise.resolve({ ok: false, skipped: true });
  syncQueue = syncQueue.then(async () => {
    const snap = join(DATA, `.sync-snap-${process.pid}.db`);
    let buf;
    try {
      try { unlinkSync(snap); } catch {}
      db.exec(`VACUUM INTO '${snap.replace(/'/g, "''")}'`);
      buf = readFileSync(snap);
    } finally {
      try { unlinkSync(snap); } catch {}
    }
    const hash = digest(buf);
    if (hash === lastUploadedHash && cachedCloudSha) {
      dbDirty = false;
      return { ok: true, unchanged: true };
    }
    if (!cachedCloudSha) cachedCloudSha = await fetchCloudSha();
    let res = await uploadCloudSnapshot(buf, cachedCloudSha);
    if (res.status === 409 || res.status === 422) {
      cachedCloudSha = await fetchCloudSha();
      res = await uploadCloudSnapshot(buf, cachedCloudSha);
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`GitHub upload failed (${res.status}): ${errText.slice(0, 160)}`);
    }
    const data = await res.json().catch(() => ({}));
    cachedCloudSha = data?.content?.sha || cachedCloudSha;
    lastUploadedHash = hash;
    lastSyncAt = new Date().toISOString();
    lastSyncError = '';
    dbDirty = false;
    return { ok: true, bytes: buf.length, lastSyncAt };
  }).catch((err) => {
    lastSyncError = err.message;
    console.warn(`Cloud Sync upload warning: ${err.message}`);
    return { ok: false, error: err.message };
  });
  return syncQueue;
}

function scheduleDbSync(delayMs = 1500) {
  if (!cloudSyncEnabled()) return;
  dbDirty = true;
  if (syncTimer) clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    syncTimer = null;
    pushDbToCloudNow();
  }, delayMs);
  syncTimer.unref?.();
}

async function flushDbSync() {
  if (!cloudSyncEnabled()) return;
  if (syncTimer) { clearTimeout(syncTimer); syncTimer = null; }
  if (dbDirty || !lastUploadedHash) await pushDbToCloudNow();
}

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('customer','seller','manager','admin','delivery')),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS products (
    id INTEGER PRIMARY KEY, seller_id INTEGER REFERENCES users(id), title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '', price REAL NOT NULL CHECK(price >= 0), mrp REAL NOT NULL CHECK(mrp >= price),
    category TEXT NOT NULL, rating REAL NOT NULL DEFAULT 4.5, reviews INTEGER NOT NULL DEFAULT 0,
    stock INTEGER NOT NULL DEFAULT 0 CHECK(stock >= 0), image TEXT NOT NULL DEFAULT '', badge TEXT NOT NULL DEFAULT '',
    is_active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), status TEXT NOT NULL DEFAULT 'CONFIRMED',
    subtotal REAL NOT NULL, shipping REAL NOT NULL DEFAULT 0, total REAL NOT NULL,
    payment_method TEXT NOT NULL DEFAULT 'COD', address_json TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS order_items (
    id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    product_id INTEGER NOT NULL REFERENCES products(id), title TEXT NOT NULL, image TEXT NOT NULL,
    price REAL NOT NULL, quantity INTEGER NOT NULL CHECK(quantity > 0)
  );
  CREATE TABLE IF NOT EXISTS reviews (
    id INTEGER PRIMARY KEY, product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    user_id INTEGER REFERENCES users(id) ON DELETE SET NULL, user_name TEXT NOT NULL,
    rating INTEGER NOT NULL CHECK(rating BETWEEN 1 AND 5), title TEXT NOT NULL DEFAULT '',
    comment TEXT NOT NULL, verified_purchase INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY, value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS order_tracking_events (
    id INTEGER PRIMARY KEY,
    order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT '',
    location_label TEXT NOT NULL DEFAULT '',
    lat REAL,
    lng REAL,
    eta_mins INTEGER,
    note TEXT NOT NULL DEFAULT '',
    updated_by TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS support_tickets (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    order_id INTEGER REFERENCES orders(id) ON DELETE SET NULL,
    subject TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'General',
    status TEXT NOT NULL DEFAULT 'OPEN' CHECK(status IN ('OPEN','IN_PROGRESS','RESOLVED')),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS support_messages (
    id INTEGER PRIMARY KEY,
    ticket_id INTEGER NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
    sender_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    sender_role TEXT NOT NULL,
    sender_name TEXT NOT NULL,
    message TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_products_category ON products(category, is_active);
  CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items(order_id);
  CREATE INDEX IF NOT EXISTS idx_reviews_product ON reviews(product_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_tracking_events_order ON order_tracking_events(order_id, id DESC);
  CREATE INDEX IF NOT EXISTS idx_support_tickets_user ON support_tickets(user_id, updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_support_msgs_ticket ON support_messages(ticket_id, id ASC);
  CREATE TABLE IF NOT EXISTS wallet_transactions (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    order_id INTEGER REFERENCES orders(id) ON DELETE SET NULL,
    type TEXT NOT NULL CHECK(type IN ('CREDIT','DEBIT')),
    amount REAL NOT NULL CHECK(amount > 0),
    balance_after REAL NOT NULL,
    reason TEXT NOT NULL,
    created_by TEXT NOT NULL DEFAULT 'System',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_wallet_txns_user ON wallet_transactions(user_id, id DESC);
  CREATE TABLE IF NOT EXISTS notifications (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    order_id INTEGER REFERENCES orders(id) ON DELETE CASCADE,
    type TEXT NOT NULL DEFAULT 'ORDER',
    title TEXT NOT NULL,
    message TEXT NOT NULL,
    link_tab TEXT NOT NULL DEFAULT 'orders',
    is_read INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, is_read, id DESC);
`);

function addColumnIfMissing(table, column, definition) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
  if (!cols.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

addColumnIfMissing('users', 'is_active', 'INTEGER NOT NULL DEFAULT 1');
addColumnIfMissing('users', 'phone', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('users', 'avatar', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('users', 'address_json', "TEXT NOT NULL DEFAULT '{}'");
addColumnIfMissing('users', 'super_coins', 'INTEGER NOT NULL DEFAULT 120');
addColumnIfMissing('users', 'wallet_balance', 'REAL NOT NULL DEFAULT 0');
addColumnIfMissing('users', 'allowed_category', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('users', 'referral_code', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('users', 'referred_by', 'INTEGER');
addColumnIfMissing('users', 'last_lat', 'REAL');
addColumnIfMissing('users', 'last_lng', 'REAL');
addColumnIfMissing('users', 'last_loc_label', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('users', 'last_loc_at', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('products', 'variants_json', "TEXT NOT NULL DEFAULT '[]'");
addColumnIfMissing('order_items', 'variant', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('orders', 'obd_checked', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('orders', 'hub_id', 'INTEGER');
addColumnIfMissing('orders', 'hub_name', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('orders', 'hub_lat', 'REAL');
addColumnIfMissing('orders', 'hub_lng', 'REAL');
addColumnIfMissing('orders', 'hub_address', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('reviews', 'images_json', "TEXT NOT NULL DEFAULT '[]'");
db.exec(`CREATE TABLE IF NOT EXISTS hubs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  city TEXT NOT NULL DEFAULT '',
  pincode TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);`);
db.exec(`CREATE TABLE IF NOT EXISTS product_questions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  user_name TEXT NOT NULL,
  question TEXT NOT NULL,
  answer TEXT NOT NULL DEFAULT '',
  answered_by TEXT NOT NULL DEFAULT '',
  answered_role TEXT NOT NULL DEFAULT '',
  answered_at TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS wishlists (
  user_id INTEGER NOT NULL,
  product_id INTEGER NOT NULL,
  saved_price REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, product_id)
);`);
db.exec(`CREATE TABLE IF NOT EXISTS referrals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  referrer_id INTEGER NOT NULL,
  referee_id INTEGER NOT NULL UNIQUE,
  coupon_code TEXT NOT NULL UNIQUE,
  discount_pct INTEGER NOT NULL DEFAULT 20,
  max_discount INTEGER NOT NULL DEFAULT 2000,
  is_used INTEGER NOT NULL DEFAULT 0,
  used_order_id INTEGER,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);`);
addColumnIfMissing('products', 'brand', "TEXT NOT NULL DEFAULT 'SHOPNEX'");
addColumnIfMissing('products', 'model3d', "TEXT NOT NULL DEFAULT 'box'");
addColumnIfMissing('products', 'colors_json', "TEXT NOT NULL DEFAULT '[]'");
addColumnIfMissing('products', 'specs_json', "TEXT NOT NULL DEFAULT '[]'");
addColumnIfMissing('products', 'highlights_json', "TEXT NOT NULL DEFAULT '[]'");
addColumnIfMissing('products', 'assured', 'INTEGER NOT NULL DEFAULT 1');
addColumnIfMissing('products', 'flipkart_url', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('products', 'delivery_charge', 'REAL');
addColumnIfMissing('products', 'approval_status', "TEXT NOT NULL DEFAULT 'APPROVED'");
addColumnIfMissing('products', 'review_note', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('products', 'images_json', "TEXT NOT NULL DEFAULT '[]'");
addColumnIfMissing('products', 'is_instant', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('products', 'instant_mins', 'INTEGER NOT NULL DEFAULT 15');
addColumnIfMissing('products', 'requires_rx', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('orders', 'discount', 'REAL NOT NULL DEFAULT 0');
addColumnIfMissing('orders', 'coupon_code', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('orders', 'external_ref', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('orders', 'tracking_url', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('orders', 'delivery_partner_id', 'INTEGER REFERENCES users(id)');
addColumnIfMissing('orders', 'delivery_notes', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('orders', 'dp_lat', 'REAL');
addColumnIfMissing('orders', 'dp_lng', 'REAL');
addColumnIfMissing('orders', 'dp_location_label', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('orders', 'dp_eta_mins', 'INTEGER');
addColumnIfMissing('orders', 'dp_updated_at', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('orders', 'dest_lat', 'REAL');
addColumnIfMissing('orders', 'dest_lng', 'REAL');
addColumnIfMissing('orders', 'delivery_otp_hash', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('orders', 'delivery_otp_expires', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('orders', 'delivery_otp_sent_at', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('orders', 'delivery_otp_preview', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('orders', 'delivered_at', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('orders', 'return_status', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('orders', 'return_type', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('orders', 'return_reason', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('orders', 'return_requested_at', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('orders', 'return_partner_id', 'INTEGER REFERENCES users(id)');
addColumnIfMissing('orders', 'coins_used', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('orders', 'coins_discount', 'REAL NOT NULL DEFAULT 0');
addColumnIfMissing('orders', 'payment_ref', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('orders', 'payment_status', "TEXT NOT NULL DEFAULT 'PENDING'");
addColumnIfMissing('orders', 'wallet_used', 'REAL NOT NULL DEFAULT 0');
addColumnIfMissing('orders', 'refund_amount', 'REAL NOT NULL DEFAULT 0');
addColumnIfMissing('orders', 'refunded_at', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('orders', 'refunded_by', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('orders', 'cust_gps_shared', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('orders', 'cust_loc_updated_at', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('orders', 'cust_loc_label', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('orders', 'delivery_mode', "TEXT NOT NULL DEFAULT 'STANDARD'");
addColumnIfMissing('orders', 'prescription_img', "TEXT NOT NULL DEFAULT ''");

// Upgrade users table CHECK constraint if an existing DB lacks 'delivery' role
const usersSchemaSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='users'").get()?.sql || '';
if (!usersSchemaSql.includes("'delivery'")) {
  db.exec('PRAGMA foreign_keys = OFF; BEGIN IMMEDIATE;');
  try {
    db.exec(`
      CREATE TABLE users_migrated (
        id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('customer','seller','manager','admin','delivery')),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        is_active INTEGER NOT NULL DEFAULT 1,
        phone TEXT NOT NULL DEFAULT ''
      );
      INSERT INTO users_migrated(id,name,email,password_hash,role,created_at,is_active,phone)
      SELECT id,name,email,password_hash,role,created_at,COALESCE(is_active,1),COALESCE(phone,'') FROM users;
      DROP TABLE users;
      ALTER TABLE users_migrated RENAME TO users;
      COMMIT;
    `);
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    console.error('Users role migration warning:', err.message);
  }
  db.exec('PRAGMA foreign_keys = ON;');
}

const passwordHash = (password, salt = randomBytes(16).toString('hex')) => `${salt}:${scryptSync(password, salt, 64).toString('hex')}`;
function checkPassword(password, encoded) {
  const [salt, original] = encoded.split(':');
  const candidate = scryptSync(password, salt, 64);
  const expected = Buffer.from(original, 'hex');
  return expected.length === candidate.length && timingSafeEqual(expected, candidate);
}

// One-time cleanup to remove all old demo accounts cleanly while keeping catalog products intact
const purgedFlag = db.prepare("SELECT value FROM settings WHERE key='demo_accounts_purged'").get();
if (!purgedFlag) {
  const demoEmails = ['customer@shopnex.in', 'seller@shopnex.in', 'manager@shopnex.in', 'admin@shopnex.in'];
  const placeholders = demoEmails.map(() => '?').join(',');
  const demoIds = db.prepare(`SELECT id FROM users WHERE email IN (${placeholders})`).all(...demoEmails).map(r => r.id);
  if (demoIds.length) {
    const idPlaceholders = demoIds.map(() => '?').join(',');
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`UPDATE products SET seller_id=NULL WHERE seller_id IN (${idPlaceholders})`).run(...demoIds);
      db.prepare(`UPDATE reviews SET user_id=NULL WHERE user_id IN (${idPlaceholders})`).run(...demoIds);
      db.prepare(`DELETE FROM orders WHERE user_id IN (${idPlaceholders})`).run(...demoIds);
      db.prepare(`DELETE FROM sessions WHERE user_id IN (${idPlaceholders})`).run(...demoIds);
      db.prepare(`DELETE FROM users WHERE id IN (${idPlaceholders})`).run(...demoIds);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      console.error('Demo cleanup warning:', err.message);
    }
  }
  db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('demo_accounts_purged','1')").run();
}

db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now());

// Optional initial Super Admin creation from environment variables on fresh cloud deploy
const envAdminEmail = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
const envAdminPass = String(process.env.ADMIN_PASSWORD || '');
if (envAdminEmail && envAdminPass.length >= 8 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(envAdminEmail)) {
  const adminCount = db.prepare("SELECT COUNT(*) AS count FROM users WHERE role='admin'").get().count;
  if (adminCount === 0) {
    const existing = db.prepare('SELECT id FROM users WHERE email=?').get(envAdminEmail);
    if (!existing) {
      const envAdminName = (process.env.ADMIN_NAME || 'Super Admin').trim().slice(0, 80) || 'Super Admin';
      db.prepare("INSERT INTO users(name,email,password_hash,role,is_active) VALUES(?,?,?,'admin',1)")
        .run(envAdminName, envAdminEmail, passwordHash(envAdminPass));
    }
  }
}

const seedProducts = [
  {
    title: 'Sonic Pro Wireless Headphones',
    brand: 'SonicWave',
    description: 'Studio-grade hybrid ANC wireless headphones with 40mm titanium drivers, plush memory-foam earcups, and 40-hour fast-charge battery life.',
    price: 3499, mrp: 5999, category: 'Electronics', rating: 4.8, reviews: 1284, stock: 34,
    photo: 'photo-1546435770-a3e426bf472b', badge: 'BESTSELLER', model3d: 'headphones', assured: 1,
    colors: [{ name: 'Obsidian Matte', hex: '#1e2638' }, { name: 'Electric Cobalt', hex: '#2874f0' }, { name: 'Sunset Coral', hex: '#ff6b57' }, { name: 'Silver Frost', hex: '#d8dee9' }],
    highlights: ['40mm Titanium Dynamic Drivers', '42dB Hybrid Active Noise Cancellation', '40 Hours Playback + 10-Min Rapid Charge', 'Dual-Device Bluetooth 5.4 Multipoint'],
    specs: [['Driver Size', '40 mm'], ['Connectivity', 'Bluetooth 5.4 & AUX'], ['Battery Life', '40 Hours'], ['Weight', '238 g'], ['Warranty', '1 Year Brand Warranty']],
  },
  {
    title: 'AeroRun Street Sneakers',
    brand: 'AeroStep',
    description: 'Engineered knit upper with dual-density rebound foam midsole made for effortless all-day street miles and high-grip traction.',
    price: 2299, mrp: 3999, category: 'Fashion', rating: 4.6, reviews: 927, stock: 28,
    photo: 'photo-1542291026-7eec264c27ff', badge: 'HOT DEAL', model3d: 'sneaker', assured: 1,
    colors: [{ name: 'Crimson Blaze', hex: '#e63946' }, { name: 'Volt Lime', hex: '#94d82d' }, { name: 'Royal Blue', hex: '#2874f0' }, { name: 'Carbon Black', hex: '#202634' }],
    highlights: ['Breathable 3D-Knit Mesh Upper', 'Dual-Density CloudBounce Sole', 'Anti-Skid Rubber Waffle Outsole', 'Ultra-Light 260g Build'],
    specs: [['Upper Material', '3D Breathable Knit'], ['Sole Material', 'EVA + Carbon Rubber'], ['Closure', 'Lace-Up'], ['Occasion', 'Running & Lifestyle'], ['Warranty', '6 Months']],
  },
  {
    title: 'Minimalist Chrono Watch',
    brand: 'Vespera',
    description: 'Precision Japanese quartz chronograph housed in brushed 316L stainless steel with scratch-resistant sapphire-coated crystal glass.',
    price: 4199, mrp: 7499, category: 'Fashion', rating: 4.7, reviews: 642, stock: 19,
    photo: 'photo-1523275335684-37898b6baf30', badge: 'ONLY TODAY', model3d: 'watch', assured: 1,
    colors: [{ name: 'Brushed Silver', hex: '#cfd6e2' }, { name: 'Midnight Navy', hex: '#1d3557' }, { name: 'Rose Gold', hex: '#d48c70' }, { name: 'Stealth Black', hex: '#1f242d' }],
    highlights: ['316L Brushed Stainless Steel Case', '50m Water Resistance', 'Japanese Quartz Chronograph Movement', 'Quick-Release Italian Leather/Steel Strap'],
    specs: [['Case Diameter', '41 mm'], ['Glass', 'Sapphire Coated'], ['Water Resistance', '5 ATM / 50m'], ['Movement', 'Japanese Quartz'], ['Warranty', '2 Years International']],
  },
  {
    title: 'Glow Ritual Skincare Set',
    brand: 'BotanicaLab',
    description: 'Dermatologist-tested 3-step radiance kit featuring Vitamin C + Hyaluronic Serum, Gentle Amino Cleanser, and Ceramide Barrier Cream.',
    price: 1299, mrp: 1899, category: 'Beauty', rating: 4.5, reviews: 553, stock: 41,
    photo: 'photo-1556228578-0d85b1a4d571', badge: 'NEW', model3d: 'skincare', assured: 1,
    colors: [{ name: 'Botanical Mint', hex: '#63c7a7' }, { name: 'Amber Gold', hex: '#f4a261' }, { name: 'Rose Quartz', hex: '#f28482' }],
    highlights: ['15% Stabilized Vitamin C Serum', 'Fragrance-Free & Cruelty-Free Formula', 'Suitable for All Skin Types', 'Recyclable Frosted Glass Packaging'],
    specs: [['Set Contents', 'Serum 30ml + Cream 50g + Cleanser'], ['Key Actives', 'Vitamin C, Niacinamide, Ceramides'], ['Skin Type', 'All Skin Types'], ['Shelf Life', '24 Months']],
  },
  {
    title: 'Studio Mini Bluetooth Speaker',
    brand: 'SonicWave',
    description: '360-degree room-filling acoustics with dual passive bass radiators, IP67 dust & water resistance, and 18 hours of non-stop music.',
    price: 1899, mrp: 2999, category: 'Electronics', rating: 4.4, reviews: 781, stock: 22,
    photo: 'photo-1608043152269-423dbba4e7e1', badge: 'TOP RATED', model3d: 'speaker', assured: 1,
    colors: [{ name: 'Deep Slate', hex: '#2b3446' }, { name: 'Royal Blue', hex: '#2874f0' }, { name: 'Forest Olive', hex: '#588157' }, { name: 'Tangerine', hex: '#fb641b' }],
    highlights: ['24W Stereo Output with Bass Boost', 'IP67 Waterproof & Dustproof', '18 Hours Battery + USB-C Fast Charge', 'TWS Stereo Pairing Ready'],
    specs: [['Output Power', '24W RMS'], ['Bluetooth', 'v5.3 (15m Range)'], ['Protection', 'IP67 Waterproof'], ['Playtime', 'Up to 18 Hours'], ['Warranty', '1 Year']],
  },
  {
    title: 'Everyday Canvas Backpack',
    brand: 'NomadPack',
    description: 'Water-repellent recycled canvas commuter backpack with suspended 16-inch laptop compartment, hidden anti-theft pocket, and luggage strap.',
    price: 1599, mrp: 2499, category: 'Home & Living', rating: 4.6, reviews: 366, stock: 32,
    photo: 'photo-1553062407-98eeb64c6a62', badge: 'TRENDING', model3d: 'backpack', assured: 1,
    colors: [{ name: 'Nordic Charcoal', hex: '#343a40' }, { name: 'Navy Ink', hex: '#223354' }, { name: 'Sandstone Tan', hex: '#b08968' }],
    highlights: ['Fits up to 16-inch Laptops', 'Water-Repellent 900D Recycled Canvas', '26L Organized Multi-Pocket Layout', 'Breathable Ergonomic Air-Mesh Back'],
    specs: [['Capacity', '26 Litres'], ['Laptop Sleeve', 'Up to 16 Inches'], ['Material', 'Recycled Water-Resistant Canvas'], ['Dimensions', '45 x 31 x 16 cm'], ['Warranty', '1 Year']],
  },
  {
    title: 'Luma Smart Desk Lamp',
    brand: 'LumaCraft',
    description: 'Architect-style articulated LED desk lamp with stepless touch dimming, 3 color temperature modes, and built-in USB-C phone charging port.',
    price: 999, mrp: 1599, category: 'Home & Living', rating: 4.3, reviews: 218, stock: 47,
    photo: 'photo-1507473885765-e6ed057f782c', badge: 'UNDER ₹1,000', model3d: 'lamp', assured: 1,
    colors: [{ name: 'Matte Graphite', hex: '#2d3142' }, { name: 'Warm Cream', hex: '#e9e4d9' }, { name: 'Sage Green', hex: '#6b9080' }],
    highlights: ['Eye-Care Flicker-Free CRI > 95 LED', '3 Color Temperatures (2700K–6500K)', '360° Flexible Metal Swing Arm', 'Integrated 15W USB-C Output Port'],
    specs: [['Power', '12W High-Efficiency LED'], ['Color Modes', 'Warm / Neutral / Cool'], ['Dimming', 'Stepless Touch Slider'], ['Material', 'Anodized Aluminum'], ['Warranty', '1 Year']],
  },
  {
    title: 'FitTrack Pro Active Band',
    brand: 'PulseX',
    description: '1.62-inch AMOLED always-on fitness tracker with continuous SpO2, 24/7 heart rate monitoring, 110+ sports modes, and 14-day battery.',
    price: 2799, mrp: 4499, category: 'Electronics', rating: 4.5, reviews: 890, stock: 16,
    photo: 'photo-1575311373937-040b8e1fd5b6', badge: 'SMART PICK', model3d: 'band', assured: 1,
    colors: [{ name: 'Midnight Black', hex: '#1e222b' }, { name: 'Electric Blue', hex: '#2874f0' }, { name: 'Neon Lime', hex: '#aacc00' }, { name: 'Coral Pink', hex: '#ff758f' }],
    highlights: ['1.62" 60Hz AMOLED Curved Display', '5ATM Swim-Proof Rating', 'SpO2, Sleep & Stress Tracking', '14-Day Magnetic Fast Charging'],
    specs: [['Display', '1.62" AMOLED (600 nits)'], ['Water Resistance', '5 ATM (50m)'], ['Battery Life', 'Up to 14 Days'], ['Compatibility', 'Android & iOS'], ['Warranty', '1 Year']],
  },
  {
    title: 'NexPhone 15 Pro 5G (256GB)',
    brand: 'NexTech',
    description: 'Aerospace-grade titanium smartphone with 6.7-inch 120Hz LTPO OLED display, 50MP triple OIS camera array, and 80W HyperCharge.',
    price: 54999, mrp: 69999, category: 'Mobiles & Tech', rating: 4.9, reviews: 3420, stock: 18,
    photo: 'photo-1511707171634-5f897ff02aa9', badge: 'FLAGSHIP 3D', model3d: 'phone', assured: 1, is_instant: 1, instant_mins: 15,
    colors: [{ name: 'Natural Titanium', hex: '#8f9499' }, { name: 'Deep Cobalt', hex: '#24478f' }, { name: 'Obsidian Black', hex: '#1b1f27' }, { name: 'Desert Gold', hex: '#c8a97e' }],
    highlights: ['6.7" 120Hz LTPO ProMotion OLED', '50MP Sony IMX Triple OIS Camera', 'Snapdragon Flagship 4nm Processor', '5000mAh Battery + 80W Fast Charger'],
    specs: [['RAM & Storage', '12GB RAM | 256GB UFS 4.0'], ['Display', '6.7" 1.5K 120Hz OLED'], ['Rear Camera', '50MP + 48MP + 12MP'], ['Battery', '5000 mAh'], ['Warranty', '1 Year Manufacturer']],
  },
  {
    title: 'AeroBook Pro 14 M3 Laptop',
    brand: 'NexTech',
    description: 'Featherweight 1.24 kg CNC-aluminum ultrabook with 14.2" 2.8K Retina-class display, 16GB unified memory, and 18-hour battery life.',
    price: 78990, mrp: 94990, category: 'Electronics', rating: 4.8, reviews: 1140, stock: 11,
    photo: 'photo-1496181133206-80ce9b88a853', badge: 'TOP DEAL', model3d: 'laptop', assured: 1,
    colors: [{ name: 'Space Silver', hex: '#b8c0cc' }, { name: 'Midnight Blue', hex: '#1e2c4a' }, { name: 'Graphite Grey', hex: '#3d434f' }],
    highlights: ['14.2" 2.8K 120Hz Anti-Glare Display', '16GB RAM + 512GB NVMe Gen4 SSD', 'Backlit Keyboard + Precision Glass Trackpad', '18 Hours All-Day Battery + Wi-Fi 6E'],
    specs: [['Processor', 'Octa-Core NextGen 3nm'], ['Memory', '16 GB Unified RAM'], ['Storage', '512 GB PCIe 4.0 SSD'], ['Weight', '1.24 kg'], ['Warranty', '1 Year Onsite']],
  },
  {
    title: 'PixelShot Z7 Mirrorless Camera',
    brand: 'OptiCore',
    description: '26MP APS-C mirrorless creator camera with 4K 60fps 10-bit video, real-time Eye-AF tracking, and 16-50mm power zoom kit lens.',
    price: 49990, mrp: 62990, category: 'Electronics', rating: 4.7, reviews: 412, stock: 9,
    photo: 'photo-1516035069371-29a1b244cc32', badge: 'CREATOR PICK', model3d: 'camera', assured: 1,
    colors: [{ name: 'Classic Black', hex: '#1f232a' }, { name: 'Retro Silver', hex: '#c8cdd6' }],
    highlights: ['26.1MP Exmor CMOS Sensor', '4K 60fps Oversampled Video', 'Vari-Angle Touch LCD for Vlogging', '5-Axis In-Body Image Stabilization'],
    specs: [['Sensor', '26.1 MP APS-C CMOS'], ['Video', '4K @ 60fps'], ['ISO Range', '100 - 51,200'], ['Mount', 'Universal E-Mount'], ['Warranty', '2 Years']],
  },
  {
    title: 'PulseX AMOLED Smartwatch',
    brand: 'PulseX',
    description: 'Precision rotary-crown smartwatch with Bluetooth calling, built-in dual-band GPS, Sapphire dial glass, and 10-day endurance.',
    price: 4999, mrp: 8999, category: 'Mobiles & Tech', rating: 4.6, reviews: 1580, stock: 25,
    photo: 'photo-1546868871-7041f2a55e12', badge: 'FLASH SALE', model3d: 'watch', assured: 1, is_instant: 1, instant_mins: 12,
    colors: [{ name: 'Graphite Slate', hex: '#2a303c' }, { name: 'Electric Blue', hex: '#2874f0' }, { name: 'Tactical Orange', hex: '#fb641b' }],
    highlights: ['1.43" 60Hz Always-On AMOLED', 'Dual-Band GPS + Bluetooth Calling', '100+ Watch Faces & 120 Sports Modes', 'IP68 & 5ATM Water Resistant'],
    specs: [['Display', '1.43" AMOLED (466x466)'], ['Calling', 'Single-Chip BT 5.3 Calling'], ['Battery', '10 Days Typical Use'], ['Strap Width', '22 mm Interchangeable'], ['Warranty', '1 Year']],
  },
  {
    title: 'Dolo 650 & Pain Relief First-Aid Pack',
    brand: 'SHOPNEX MedCare',
    description: 'Rapid fever & headache relief tablets pack (Strip of 15) with soothing balm for instant home medical care. Delivered in 12 minutes.',
    price: 79, mrp: 110, category: 'Medical & Pharmacy', rating: 4.9, reviews: 2140, stock: 80,
    photo: 'photo-1584308666744-24d5c474f2ae', badge: '⚡ 12 MIN', model3d: 'medicine', assured: 1, is_instant: 1, instant_mins: 12, requires_rx: 0,
    colors: [{ name: 'Clinical Blue', hex: '#0ea5e9' }, { name: 'Med Green', hex: '#10b981' }],
    highlights: ['Fast 12-Minute Express Medical Delivery', 'Sealed Pharmacy Batch · Verified Expiry', 'Fever, Body Ache & Cold Relief', 'Tamper-Proof Hygienic Packaging'],
    specs: [['Delivery Speed', '12 Mins Instant'], ['Pack Size', '15 Tablets + Relief Balm'], ['Prescription', 'OTC · Not Required'], ['Storage', 'Cool Dry Place']],
  },
  {
    title: 'Digital Pulse Oximeter & Thermometer Kit',
    brand: 'MedCore Pro',
    description: 'Clinically calibrated fingertip SpO2 blood oxygen monitor + fast-read digital fever thermometer with OLED display.',
    price: 899, mrp: 1599, category: 'Medical & Pharmacy', rating: 4.8, reviews: 760, stock: 40,
    photo: 'photo-1631549916768-4119b2e5f926', badge: '⚡ 15 MIN', model3d: 'firstaid', assured: 1, is_instant: 1, instant_mins: 15, requires_rx: 0,
    colors: [{ name: 'Clinical White', hex: '#e2e8f0' }, { name: 'Med Blue', hex: '#2874f0' }],
    highlights: ['15-Min Instant Home Delivery', 'Dual-Color OLED SpO2 + Pulse Rate', '10-Second Waterproof Thermometer', 'Includes Batteries & Carry Pouch'],
    specs: [['Delivery Speed', '15 Mins Instant'], ['Accuracy', '±2% SpO2 Clinical Grade'], ['Prescription', 'Not Required'], ['Warranty', '1 Year']],
  },
  {
    title: 'Antiseptic & Sterile Bandage Emergency Kit',
    brand: 'SafeCare Plus',
    description: 'Complete emergency first-aid kit with antiseptic liquid, cotton gauze, waterproof bandages, medical tape & burn relief gel.',
    price: 249, mrp: 399, category: 'Medical & Pharmacy', rating: 4.8, reviews: 980, stock: 65,
    photo: 'photo-1603398938378-e54eab446dde', badge: '⚡ 10 MIN', model3d: 'firstaid', assured: 1, is_instant: 1, instant_mins: 10, requires_rx: 0,
    colors: [{ name: 'First-Aid Red', hex: '#ef4444' }, { name: 'Med Green', hex: '#16a34a' }],
    highlights: ['10-Min Emergency Doorstep Delivery', '32-Piece Home & Travel First-Aid Kit', 'Sterile Cotton, Antiseptic & Burn Gel', 'Compact Waterproof Medical Box'],
    specs: [['Delivery Speed', '10 Mins Instant'], ['Contents', '32 Sterile Medical Items'], ['Prescription', 'Not Required'], ['Shelf Life', '24 Months']],
  },
  {
    title: 'NeuroBion Forte & Vitamin D3 Rx Immunity Pack',
    brand: 'MedLife Pharmacy',
    description: 'Pharmacist-verified Vitamin B-Complex + D3 60K immunity & nerve support pack. Quick doctor prescription (Rx) check at checkout.',
    price: 349, mrp: 499, category: 'Medical & Pharmacy', rating: 4.7, reviews: 530, stock: 50,
    photo: 'photo-1587854692152-cbe660dbde88', badge: '℞ Rx · 15 MIN', model3d: 'medicine', assured: 1, is_instant: 1, instant_mins: 15, requires_rx: 1,
    colors: [{ name: 'Med Green', hex: '#10b981' }, { name: 'Pharma Blue', hex: '#0284c7' }],
    highlights: ['15-Min Pharmacy Express Delivery', 'Pharmacist Rx Verification Included', 'Vitamin B12 + D3 60,000 IU Combo', '100% Authentic Sealed Pharmacy Stock'],
    specs: [['Delivery Speed', '15 Mins Instant'], ['Prescription', 'Rx Upload Required'], ['Form', 'Tablets + Softgels'], ['Storage', 'Below 25°C']],
  },
];

const findProd = db.prepare('SELECT id FROM products WHERE title=?');
const insertProd = db.prepare(`INSERT INTO products(seller_id,title,brand,description,price,mrp,category,rating,reviews,stock,image,badge,model3d,colors_json,specs_json,highlights_json,assured,is_instant,instant_mins,requires_rx)
  VALUES(NULL,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
const enrichProd = db.prepare(`UPDATE products SET brand=?,model3d=?,colors_json=?,specs_json=?,highlights_json=?,assured=?,is_instant=?,instant_mins=?,requires_rx=? WHERE id=?`);

for (const p of seedProducts) {
  const existing = findProd.get(p.title);
  const img = `https://images.unsplash.com/${p.photo}?auto=format&fit=crop&w=900&q=85`;
  const colorsJson = JSON.stringify(p.colors);
  const specsJson = JSON.stringify(p.specs);
  const highlightsJson = JSON.stringify(p.highlights);
  const isInst = p.is_instant ? 1 : 0;
  const instMins = Number(p.instant_mins || 15);
  const reqRx = p.requires_rx ? 1 : 0;
  if (!existing) {
    insertProd.run(p.title, p.brand, p.description, p.price, p.mrp, p.category, p.rating, p.reviews, p.stock, img, p.badge, p.model3d, colorsJson, specsJson, highlightsJson, p.assured, isInst, instMins, reqRx);
  } else {
    enrichProd.run(p.brand, p.model3d, colorsJson, specsJson, highlightsJson, p.assured, isInst, instMins, reqRx, existing.id);
  }
}

const reviewCount = db.prepare('SELECT COUNT(*) AS count FROM reviews').get().count;
if (reviewCount === 0) {
  const allProds = db.prepare('SELECT id FROM products').all();
  const sampleReviews = [
    ['Rohan Verma', 5, 'Mind-blowing quality & 3D preview matched reality!', 'Checked the 3D view before ordering and it looks identical in hand. Packaging was super premium and delivery arrived next day.'],
    ['Priya Nair', 5, 'Worth every rupee — fast delivery', 'Great discount during the sale plus bank offer made it a steal. Build quality feels solid and reliable.'],
    ['Siddharth Joshi', 4, 'Very good value for money', 'Works smoothly right out of the box. Finish and performance are impressive at this price point.'],
  ];
  const insertReview = db.prepare('INSERT INTO reviews(product_id,user_name,rating,title,comment,verified_purchase) VALUES(?,?,?,?,?,1)');
  for (const prod of allProds) {
    for (const [name, rating, title, comment] of sampleReviews) {
      insertReview.run(prod.id, name, rating, title, comment);
    }
  }
}

const IS_PRODUCTION = Boolean(process.env.RENDER || process.env.NODE_ENV === 'production');
const SECRET_SOURCE = (process.env.APP_SECRET || process.env.CLOUD_SYNC_GITHUB_TOKEN || '').trim();
const SECRET_KEY = SECRET_SOURCE ? createHash('sha256').update(`shopnex-vault:${SECRET_SOURCE}`).digest() : null;

function encryptSecret(plain) {
  const val = String(plain || '').trim();
  if (!val || !SECRET_KEY || val.startsWith('enc:v1:')) return val;
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', SECRET_KEY, iv);
  const encrypted = Buffer.concat([cipher.update(val, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

function decryptSecret(stored) {
  const val = String(stored || '').trim();
  if (!val.startsWith('enc:v1:')) return val;
  if (!SECRET_KEY) return '';
  try {
    const [, , ivHex, tagHex, dataHex] = val.split(':');
    const decipher = createDecipheriv('aes-256-gcm', SECRET_KEY, Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    return Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
}

const rateBuckets = new Map();
const deliveryOtpAttempts = new Map();

function getClientIp(req) {
  const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xff || req.socket?.remoteAddress || 'unknown';
}

function hitRateLimit(bucketName, key, max, windowMs) {
  let bucket = rateBuckets.get(bucketName);
  if (!bucket) {
    bucket = new Map();
    rateBuckets.set(bucketName, bucket);
  }
  const now = Date.now();
  const cutoff = now - windowMs;
  const prev = (bucket.get(key) || []).filter(ts => ts > cutoff);
  if (prev.length >= max) {
    bucket.set(key, prev);
    const retryAfterSec = Math.max(1, Math.ceil((prev[0] + windowMs - now) / 1000));
    return { limited: true, retryAfterSec };
  }
  prev.push(now);
  bucket.set(key, prev);
  if (bucket.size > 4000) {
    for (const [k, list] of bucket) {
      const fresh = list.filter(ts => ts > cutoff);
      if (!fresh.length) bucket.delete(k);
      else bucket.set(k, fresh);
    }
  }
  return { limited: false, retryAfterSec: 0 };
}

function enforceRateLimit(res, bucketName, key, max, windowMs, msg) {
  const check = hitRateLimit(bucketName, key, max, windowMs);
  if (!check.limited) return true;
  res.setHeader('Retry-After', String(check.retryAfterSec));
  fail(res, 429, `${msg} Try again in ${check.retryAfterSec}s.`);
  return false;
}

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'geolocation=(self), camera=(self), microphone=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' https: http: data: blob:; media-src 'self' blob:; connect-src 'self' data: blob:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
};

const otpStore = new Map();

const getSetting = (key, fallback = '') => db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value ?? fallback;
const setSetting = (key, value) => db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)').run(key, String(value ?? ''));

// Encrypt any legacy plaintext mail credentials at rest when vault key is available
if (SECRET_KEY) {
  for (const secretKey of ['smtp_pass', 'email_api_key']) {
    const rawVal = getSetting(secretKey, '');
    if (rawVal && !rawVal.startsWith('enc:v1:')) {
      setSetting(secretKey, encryptSecret(rawVal));
    }
  }
}
const numSetting = (key, fallback = 0) => {
  const raw = String(getSetting(key, '') ?? '').trim();
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : fallback;
};
function getPaymentConfig() {
  const envFee = process.env.SHIPPING_FEE !== undefined && process.env.SHIPPING_FEE !== '' ? Math.max(0, Math.round(Number(process.env.SHIPPING_FEE) || 0)) : 0;
  const envMin = process.env.FREE_SHIPPING_MIN !== undefined && process.env.FREE_SHIPPING_MIN !== '' ? Math.max(0, Math.round(Number(process.env.FREE_SHIPPING_MIN) || 0)) : 499;
  return {
    upiId: (getSetting('merchant_upi_id') || process.env.MERCHANT_UPI_ID || 'shopnex@ybl').trim(),
    merchantName: (getSetting('merchant_upi_name') || process.env.MERCHANT_UPI_NAME || 'SHOPNEX Commerce').trim(),
    gstin: (getSetting('merchant_gstin') || process.env.MERCHANT_GSTIN || '23AABCS1429B1Z5').trim(),
    shippingFee: numSetting('shipping_fee', envFee),
    freeShippingMin: numSetting('free_shipping_min', envMin),
  };
}
function getInstantHubConfig() {
  const rawLat = Number(getSetting('instant_hub_lat', '22.7196'));
  const rawLng = Number(getSetting('instant_hub_lng', '75.8577'));
  const rawMax = Number(getSetting('instant_max_km', '2'));
  return {
    hubLabel: (getSetting('instant_hub_label') || 'SHOPNEX Dark Store').trim(),
    hubPincode: (getSetting('instant_hub_pincode') || '452001').trim(),
    hubLat: Number.isFinite(rawLat) && rawLat >= -90 && rawLat <= 90 ? rawLat : 22.7196,
    hubLng: Number.isFinite(rawLng) && rawLng >= -180 && rawLng <= 180 ? rawLng : 75.8577,
    maxKm: Number.isFinite(rawMax) ? Math.min(2, Math.max(0.5, Number(rawMax.toFixed(2)))) : 2,
  };
}
const FESTIVAL_PRESETS = {
  default: {
    festivalId: 'default', name: 'Standard SHOPNEX', emoji: '🛍️', badge: 'STANDARD UI',
    title: 'Spin, inspect & shop in 3D.', subtitle: 'Classic Flipkart-blue SHOPNEX storefront & standard offers.',
    couponCode: '', discountPct: 0, maxDiscount: 0, autoApply: false,
    bannerBg: 'linear-gradient(135deg, #2874f0 0%, #1d4ed8 100%)', accentColor: '#2874f0',
  },
  newyear: {
    festivalId: 'newyear', name: 'Happy New Year', emoji: '🎆', badge: '🎆 NEW YEAR MEGA CELEBRATION',
    title: 'Happy New Year Sale — 20% OFF!', subtitle: 'Kickstart the New Year with 20% instant off (up to ₹2,000) + Double SuperCoins!',
    couponCode: 'NEWYEAR20', discountPct: 20, maxDiscount: 2000, autoApply: true,
    bannerBg: 'linear-gradient(135deg, #0f172a 0%, #312e81 55%, #b45309 100%)', accentColor: '#d97706',
  },
  diwali: {
    festivalId: 'diwali', name: 'Diwali Dhamaka', emoji: '🪔', badge: '🪔 DIWALI LIGHTS & DHAMAKA SALE',
    title: 'Shubh Diwali — Flat 25% OFF!', subtitle: 'Celebrate Diwali with 25% festive discount (up to ₹2,500) on 3D Tech, Fashion & Gifts.',
    couponCode: 'DIWALI25', discountPct: 25, maxDiscount: 2500, autoApply: true,
    bannerBg: 'linear-gradient(135deg, #7c2d12 0%, #b45309 55%, #ea580c 100%)', accentColor: '#ea580c',
  },
  holi: {
    festivalId: 'holi', name: 'Holi Rangotsav', emoji: '🎨', badge: '🎨 HOLI RANGOTSAV FESTIVAL',
    title: 'Happy Holi — Splash 20% OFF!', subtitle: 'Colors of savings! Enjoy 20% OFF (up to ₹1,500) across all categories.',
    couponCode: 'HOLI20', discountPct: 20, maxDiscount: 1500, autoApply: true,
    bannerBg: 'linear-gradient(135deg, #be185d 0%, #7e22ce 50%, #0284c7 100%)', accentColor: '#db2777',
  },
  republic: {
    festivalId: 'republic', name: 'Republic / Freedom Sale', emoji: '🇮🇳', badge: '🇮🇳 GREAT INDIA FREEDOM SALE',
    title: 'Jai Hind Sale — 15% OFF!', subtitle: 'Proudly celebrate with 15% instant savings (up to ₹1,500) on every order.',
    couponCode: 'INDIA15', discountPct: 15, maxDiscount: 1500, autoApply: true,
    bannerBg: 'linear-gradient(135deg, #ea580c 0%, #1e3a8a 52%, #15803d 100%)', accentColor: '#ea580c',
  },
  eid: {
    festivalId: 'eid', name: 'Eid Mubarak Sale', emoji: '🌙', badge: '🌙 EID MUBARAK CRESCENT SALE',
    title: 'Eid Mubarak — 20% Festive OFF!', subtitle: 'Share joy & gifts with 20% OFF (up to ₹2,000) across fashion, tech & more.',
    couponCode: 'EID20', discountPct: 20, maxDiscount: 2000, autoApply: true,
    bannerBg: 'linear-gradient(135deg, #064e3b 0%, #047857 60%, #b45309 100%)', accentColor: '#059669',
  },
  christmas: {
    festivalId: 'christmas', name: 'Christmas Carnival', emoji: '🎄', badge: '🎄 MERRY CHRISTMAS & WINTER FEST',
    title: 'Christmas Carnival — 20% OFF!', subtitle: 'Unwrap holiday cheer with 20% OFF (up to ₹2,000) on gifts & gadgets.',
    couponCode: 'XMAS20', discountPct: 20, maxDiscount: 2000, autoApply: true,
    bannerBg: 'linear-gradient(135deg, #991b1b 0%, #166534 100%)', accentColor: '#dc2626',
  },
  rakhi: {
    festivalId: 'rakhi', name: 'Raksha Bandhan', emoji: '🎀', badge: '🎀 RAKSHA BANDHAN GIFT FEST',
    title: 'Rakhi Special — 15% OFF Gifts!', subtitle: 'Celebrate sibling love with 15% OFF (up to ₹1,200) on watches, bags & gifts.',
    couponCode: 'RAKHI15', discountPct: 15, maxDiscount: 1200, autoApply: true,
    bannerBg: 'linear-gradient(135deg, #9d174d 0%, #6d28d9 100%)', accentColor: '#be185d',
  },
  bigsale: {
    festivalId: 'bigsale', name: 'Big Mega 3D Sale', emoji: '🔥', badge: '🔥 BIG BILLION 3D MEGA SALE',
    title: 'Mega 3D Drop — Up to 30% OFF!', subtitle: 'Biggest sale of the season: 30% extra off (up to ₹3,000) on everything!',
    couponCode: 'MEGA30', discountPct: 30, maxDiscount: 3000, autoApply: true,
    bannerBg: 'linear-gradient(135deg, #1e293b 0%, #2874f0 55%, #f97316 100%)', accentColor: '#f97316',
  },
};
function getFestivalConfig() {
  const raw = getSetting('festival_config', '');
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      const base = FESTIVAL_PRESETS[parsed.festivalId] || FESTIVAL_PRESETS.default;
      return { ...base, ...parsed };
    } catch {}
  }
  return { ...FESTIVAL_PRESETS.default };
}
function computeOrderShipping(lines, discountedSubtotal) {
  const { shippingFee, freeShippingMin } = getPaymentConfig();
  const explicitLines = lines.filter(l => l.delivery_charge !== null && l.delivery_charge !== undefined);
  const defaultLines = lines.filter(l => l.delivery_charge === null || l.delivery_charge === undefined);
  const explicitFee = explicitLines.length
    ? Math.max(...explicitLines.map(l => Math.max(0, Math.round(Number(l.delivery_charge) || 0))))
    : 0;
  const freeUnlocked = freeShippingMin > 0 && discountedSubtotal >= freeShippingMin;
  const defaultFee = defaultLines.length && shippingFee > 0 && !freeUnlocked ? shippingFee : 0;
  if (!explicitLines.length) return defaultFee;
  if (!defaultLines.length) return explicitFee;
  return Math.max(explicitFee, defaultFee);
}

function getSmtpConfig() {
  const provider = (getSetting('email_provider') || process.env.EMAIL_PROVIDER || 'gmail').trim().toLowerCase();
  const user = (getSetting('smtp_user') || process.env.SMTP_USER || '').trim();
  const pass = decryptSecret(getSetting('smtp_pass') || process.env.SMTP_PASS || '').replace(/\s+/g, '');
  const apiKey = decryptSecret(getSetting('email_api_key') || process.env.EMAIL_API_KEY || '').trim();
  const fromName = (getSetting('smtp_from_name') || process.env.SMTP_FROM_NAME || 'SHOPNEX').trim();
  const envAllow = process.env.ALLOW_OTP_PREVIEW;
  const dbExplicit = getSetting('allow_otp_preview_explicit', '');
  const rawPreview = envAllow !== undefined ? envAllow : (IS_PRODUCTION && dbExplicit !== '1' ? '0' : getSetting('allow_otp_preview', IS_PRODUCTION ? '0' : '1'));
  const allowPreview = String(rawPreview) === '1';
  const configured = provider === 'gmail'
    ? Boolean(user && pass)
    : (provider === 'apps_script' ? /^https?:\/\//i.test(apiKey) : Boolean(user && apiKey));
  return { provider, user, pass, apiKey, fromName, allowPreview, configured };
}

function buildOtpMailContent(cleanFrom, cleanName, code, { purpose = 'login', orderId = '', itemSummary = '', deliveredBy = '', orderTotal = '', returnType = '', returnReason = '', statusNote = '', refundAmount = '', walletBalance = '' } = {}) {
  const wrapHtml = (inner) => `<!doctype html><html><body style="margin:0;padding:16px;background:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;font-size:14px;line-height:1.65;color:#1e293b"><div style="max-width:500px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:10px;padding:20px 22px">${inner}<hr style="border:0;border-top:1px solid #e2e8f0;margin:18px 0 12px"/><div style="font-size:12px;color:#64748b">${cleanFrom} · Order &amp; Account Updates</div></div></body></html>`;

  if (purpose === 'wallet_refund') {
    const cleanItems = String(itemSummary || '').replace(/[<>&\r\n]/g, '').slice(0, 100);
    const subject = `Wallet balance updated for order #${orderId} (${cleanFrom})`;
    const textPart = [
      `Hi ${cleanName},`,
      '',
      `We have added Rs ${refundAmount} to your ${cleanFrom} Wallet for returned order #${orderId}${cleanItems ? ` (${cleanItems})` : ''}.`,
      `Your updated wallet balance is Rs ${walletBalance}. You can use it anytime at checkout.`,
      '',
      `Best regards,`,
      `${cleanFrom} Team`,
    ].join('\r\n');
    const htmlPart = wrapHtml([
      `<p style="margin:0 0 10px">Hi ${cleanName},</p>`,
      `<p style="margin:0 0 10px">We have added <strong>Rs ${refundAmount}</strong> to your ${cleanFrom} Wallet for order <strong>#${orderId}</strong>${cleanItems ? ` (${cleanItems})` : ''}.</p>`,
      `<p style="margin:0 0 10px">Updated Wallet Balance: <strong>Rs ${walletBalance}</strong>. You can apply this directly on your next order.</p>`,
      `<p style="margin:0">Best regards,<br/><strong>${cleanFrom} Team</strong></p>`,
    ].join(''));
    return { subject, textPart, htmlPart };
  }
  if (purpose === 'order_placed') {
    const cleanItems = String(itemSummary || '').replace(/[<>&\r\n]/g, '').slice(0, 120);
    const subject = `Order #${orderId} confirmed — ${cleanFrom}`;
    const textPart = [
      `Hi ${cleanName},`,
      '',
      `Thank you for your order (#${orderId})${cleanItems ? ` for ${cleanItems}` : ''}.`,
      orderTotal ? `Order Total: Rs ${orderTotal}` : '',
      'You can follow live delivery updates inside My Orders.',
      '',
      `Best regards,`,
      `${cleanFrom} Team`,
    ].filter(Boolean).join('\r\n');
    const htmlPart = wrapHtml([
      `<p style="margin:0 0 10px">Hi ${cleanName},</p>`,
      `<p style="margin:0 0 10px">Thank you for shopping with ${cleanFrom}. Your order <strong>#${orderId}</strong>${cleanItems ? ` (${cleanItems})` : ''} is confirmed.</p>`,
      orderTotal ? `<p style="margin:0 0 10px">Order Total: <strong>Rs ${orderTotal}</strong></p>` : '',
      `<p style="margin:0 0 10px">You can check live delivery updates anytime in <strong>My Orders</strong>.</p>`,
      `<p style="margin:0">Best regards,<br/><strong>${cleanFrom} Team</strong></p>`,
    ].join(''));
    return { subject, textPart, htmlPart };
  }
  if (purpose === 'return_requested' || purpose === 'return_update') {
    const cleanItems = String(itemSummary || '').replace(/[<>&\r\n]/g, '').slice(0, 100);
    const reqKind = returnType === 'REPLACEMENT' ? 'replacement' : 'return';
    const subject = purpose === 'return_update'
      ? `Update on your ${reqKind} for order #${orderId} (${cleanFrom})`
      : `Request received for order #${orderId} (${cleanFrom})`;
    const msgLine = purpose === 'return_update'
      ? `${statusNote || `Your ${reqKind} request status has been updated.`}`
      : `We received your ${reqKind} request for order #${orderId}${cleanItems ? ` (${cleanItems})` : ''}. Our delivery partner will arrive for pickup soon.${returnReason ? ` Note: ${returnReason}` : ''}`;
    const textPart = [`Hi ${cleanName},`, '', msgLine, '', `Best regards,`, `${cleanFrom} Team`].join('\r\n');
    const htmlPart = wrapHtml([
      `<p style="margin:0 0 10px">Hi ${cleanName},</p>`,
      `<p style="margin:0 0 10px">${msgLine}</p>`,
      `<p style="margin:0">Best regards,<br/><strong>${cleanFrom} Team</strong></p>`,
    ].join(''));
    return { subject, textPart, htmlPart };
  }
  if (purpose === 'delivered') {
    const cleanItems = String(itemSummary || '').replace(/[<>&\r\n]/g, '').slice(0, 100);
    const cleanRider = String(deliveredBy || '').replace(/[<>&\r\n]/g, '').slice(0, 60);
    const itemLine = cleanItems ? ` (${cleanItems})` : '';
    const subject = `Package delivered for order #${orderId} (${cleanFrom})`;
    const textPart = [
      `Hi ${cleanName},`,
      '',
      `Your ${cleanFrom} order #${orderId}${itemLine} has been delivered${cleanRider ? ` by ${cleanRider}` : ''}.`,
      orderTotal ? `Order Total: Rs ${orderTotal}` : '',
      'Thank you for shopping with us.',
      '',
      `Best regards,`,
      `${cleanFrom} Team`,
    ].filter(Boolean).join('\r\n');
    const htmlPart = wrapHtml([
      `<p style="margin:0 0 10px">Hi ${cleanName},</p>`,
      `<p style="margin:0 0 10px">Your ${cleanFrom} order <strong>#${orderId}</strong>${itemLine} has been <strong>delivered</strong>${cleanRider ? ` by ${cleanRider}` : ''}.</p>`,
      orderTotal ? `<p style="margin:0 0 10px">Order Total: <strong>Rs ${orderTotal}</strong></p>` : '',
      `<p style="margin:0">Best regards,<br/><strong>${cleanFrom} Team</strong></p>`,
    ].join(''));
    return { subject, textPart, htmlPart };
  }
  if (purpose === 'delivery') {
    const cleanItems = String(itemSummary || '').replace(/[<>&\r\n]/g, '').slice(0, 80);
    const itemLine = cleanItems ? ` for ${cleanItems}` : '';
    const subject = `Your parcel handover code for order #${orderId} (${cleanFrom})`;
    const textPart = [
      `Hi ${cleanName},`,
      '',
      `Our delivery partner has arrived for your ${cleanFrom} order #${orderId}${itemLine}.`,
      `Your handover confirmation code is: ${code} (valid for 10 minutes).`,
      'Please share this code only after receiving your parcel.',
      '',
      `Best regards,`,
      `${cleanFrom} Team`,
    ].join('\r\n');
    const htmlPart = wrapHtml([
      `<p style="margin:0 0 10px">Hi ${cleanName},</p>`,
      `<p style="margin:0 0 10px">Our delivery partner has arrived for order <strong>#${orderId}</strong>${itemLine}.</p>`,
      `<p style="margin:0 0 10px">Handover code: <strong style="font-size:18px;letter-spacing:2px;color:#0f172a">${code}</strong> (valid 10 minutes)</p>`,
      `<p style="margin:0 0 10px;color:#475569">Please share this number only after checking your parcel.</p>`,
      `<p style="margin:0">Best regards,<br/><strong>${cleanFrom} Team</strong></p>`,
    ].join(''));
    return { subject, textPart, htmlPart };
  }
  const subject = `Your sign-in code for ${cleanFrom}`;
  const textPart = [
    `Hi ${cleanName},`,
    '',
    `Your ${cleanFrom} sign-in code is: ${code}`,
    'This code stays valid for 5 minutes.',
    '',
    'Best regards,',
    `${cleanFrom} Team`,
  ].join('\r\n');
  const htmlPart = wrapHtml([
    `<p style="margin:0 0 10px">Hi ${cleanName},</p>`,
    `<p style="margin:0 0 10px">Your ${cleanFrom} sign-in code is: <strong style="font-size:18px;letter-spacing:2px;color:#0f172a">${code}</strong></p>`,
    `<p style="margin:0 0 10px;color:#475569">This code expires in 5 minutes. If you did not ask to sign in, you can ignore this message.</p>`,
    `<p style="margin:0">Best regards,<br/><strong>${cleanFrom} Team</strong></p>`,
  ].join(''));
  return { subject, textPart, htmlPart };
}

async function sendOtpEmail({ to, code = '', recipientName = 'Customer', purpose = 'login', orderId = '', itemSummary = '', deliveredBy = '', orderTotal = '', returnType = '', returnReason = '', statusNote = '', refundAmount = '', walletBalance = '' }) {
  const cfg = getSmtpConfig();
  if (!cfg.configured) {
    throw new Error('Email OTP delivery is not configured yet.');
  }
  const cleanFrom = cfg.fromName.replace(/[\r\n<>"]/g, '');
  const cleanName = recipientName.replace(/[<>&\r\n]/g, '');
  const { subject, textPart, htmlPart } = buildOtpMailContent(cleanFrom, cleanName, code, { purpose, orderId, itemSummary, deliveredBy, orderTotal, returnType, returnReason, statusNote, refundAmount, walletBalance });

  if (cfg.provider === 'apps_script') {
    const res = await fetch(cfg.apiKey, {
      method: 'POST',
      redirect: 'follow',
      signal: AbortSignal.timeout(15000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ to, subject, text: textPart, html: htmlPart, fromName: cleanFrom }),
    });
    const raw = await res.text().catch(() => '');
    let data = null;
    try { data = JSON.parse(raw); } catch {}
    if (!res.ok || !data || data.ok !== true) {
      let detail = data?.error || '';
      if (!detail) {
        if (/ServiceLogin|accounts\.google\.com/i.test(raw)) detail = 'Apps Script is not public — set "Who has access: Anyone" and deploy a New version.';
        else if (/Authorization|permission/i.test(raw)) detail = 'GmailApp permission required — click Run once inside Apps Script editor, allow permission, and deploy New version.';
        else detail = raw.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140) || 'Check Web App URL and deployment.';
      }
      throw new Error(`Gmail Apps Script error (${res.status}): ${detail}`);
    }
    return { provider: 'apps_script', scriptVer: Number(data?.scriptVer || 1) };
  }

  if (cfg.provider === 'brevo') {
    const res = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      signal: AbortSignal.timeout(12000),
      headers: { 'api-key': cfg.apiKey, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        sender: { name: cleanFrom, email: cfg.user },
        to: [{ email: to, name: cleanName }],
        subject,
        htmlContent: htmlPart,
        textContent: textPart,
      }),
    });
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(`Brevo API error (${res.status}): ${errData.message || 'Check your Brevo API key & verified sender email.'}`);
    }
    return;
  }

  if (cfg.provider === 'resend') {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      signal: AbortSignal.timeout(12000),
      headers: { Authorization: `Bearer ${cfg.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: `${cleanFrom} <${cfg.user}>`,
        to: [to],
        subject,
        html: htmlPart,
        text: textPart,
      }),
    });
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(`Resend API error (${res.status}): ${errData.message || 'Check your Resend API key & sender domain.'}`);
    }
    return;
  }

  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host: 'smtp.gmail.com', port: 465, servername: 'smtp.gmail.com' });
    socket.setTimeout(12000);

    let buffer = '';
    let step = 0;
    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      try { socket.end(); } catch {}
      err ? reject(err) : resolve();
    };

    const sendLine = (line) => socket.write(`${line}\r\n`);
    const msgId = `<${Date.now()}.${randomBytes(8).toString('hex')}@mail.gmail.com>`;
    const boundary = `shopnex_${randomBytes(10).toString('hex')}`;

    const mailBody = [
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: ${msgId}`,
      `From: ${cleanFrom} <${cfg.user}>`,
      `Reply-To: ${cleanFrom} <${cfg.user}>`,
      `To: <${to}>`,
      `Subject: ${subject}`,
      'MIME-Version: 1.0',
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: 7bit',
      '',
      textPart,
      '',
      `--${boundary}`,
      'Content-Type: text/html; charset=UTF-8',
      'Content-Transfer-Encoding: 7bit',
      '',
      htmlPart,
      '',
      `--${boundary}--`,
      '.',
    ].join('\r\n');

    socket.on('timeout', () => finish(new Error('Connection to Gmail SMTP timed out. (Render Free blocks SMTP port 465 — switch provider to Gmail Apps Script HTTPS or Brevo API in /admin)')));
    socket.on('error', (err) => finish(new Error(`Gmail SMTP error: ${err.message}`)));
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\r\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line) continue;
        if (/^\d{3}-/.test(line)) continue;
        const status = Number(line.slice(0, 3));
        if (Number.isNaN(status)) continue;
        if (status >= 400) {
          if (status === 535) return finish(new Error('Gmail authentication failed. Use your Gmail address and a 16-digit Google App Password.'));
          return finish(new Error(`Gmail SMTP rejected (${status}): ${line.slice(4)}`));
        }
        if (step === 0 && status === 220) { step = 1; sendLine('EHLO shopnex.app'); }
        else if (step === 1 && status === 250) { step = 2; sendLine('AUTH LOGIN'); }
        else if (step === 2 && status === 334) { step = 3; sendLine(Buffer.from(cfg.user).toString('base64')); }
        else if (step === 3 && status === 334) { step = 4; sendLine(Buffer.from(cfg.pass).toString('base64')); }
        else if (step === 4 && status === 235) { step = 5; sendLine(`MAIL FROM:<${cfg.user}>`); }
        else if (step === 5 && status === 250) { step = 6; sendLine(`RCPT TO:<${to}>`); }
        else if (step === 6 && (status === 250 || status === 251)) { step = 7; sendLine('DATA'); }
        else if (step === 7 && status === 354) { step = 8; sendLine(mailBody); }
        else if (step === 8 && status === 250) { step = 9; sendLine('QUIT'); finish(); }
      }
    });
  });
}

const sendJson = (res, status, data) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS });
  res.end(JSON.stringify(data));
};
const fail = (res, status, message) => sendJson(res, status, { error: message });
const safeParseObj = (value) => {
  try { const parsed = JSON.parse(value || '{}'); return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}; } catch { return {}; }
};
const publicUser = (user) => ({
  id: user.id,
  name: user.name,
  email: user.email,
  role: user.role,
  phone: user.phone || '',
  avatar: user.avatar || '',
  address: safeParseObj(user.address_json),
  superCoins: Number(user.super_coins ?? 120),
  walletBalance: Number(Number(user.wallet_balance ?? 0).toFixed(2)),
  allowedCategory: user.allowed_category || '',
  is_active: Boolean(user.is_active ?? 1),
});
const getAuth = (req) => {
  const token = req.headers.authorization?.match(/^Bearer (.+)$/i)?.[1];
  if (!token) return null;
  return db.prepare(`SELECT u.id,u.name,u.email,u.role,u.phone,u.avatar,u.address_json,u.super_coins,u.wallet_balance,u.allowed_category,u.is_active FROM sessions s JOIN users u ON u.id=s.user_id
    WHERE s.token_hash=? AND s.expires_at>? AND u.is_active=1`).get(digest(token), Date.now()) || null;
};
function creditOrDebitUserWallet({ userId, orderId = null, type, amount, reason, createdBy = 'System' }) {
  const amt = Number(Number(amount).toFixed(2));
  if (!Number.isFinite(amt) || amt <= 0) throw new Error('Wallet amount must be positive.');
  const curRow = db.prepare('SELECT wallet_balance FROM users WHERE id=?').get(userId);
  if (!curRow) throw new Error('User not found.');
  const current = Number(curRow.wallet_balance || 0);
  if (type === 'DEBIT' && amt > current + 0.001) {
    throw Object.assign(new Error('Insufficient wallet balance.'), { status: 409 });
  }
  const next = type === 'CREDIT'
    ? Number((current + amt).toFixed(2))
    : Number(Math.max(0, current - amt).toFixed(2));
  db.prepare('UPDATE users SET wallet_balance=? WHERE id=?').run(next, userId);
  db.prepare('INSERT INTO wallet_transactions(user_id,order_id,type,amount,balance_after,reason,created_by,created_at) VALUES(?,?,?,?,?,?,?,?)')
    .run(userId, orderId, type, amt, next, reason, createdBy, new Date().toISOString());
  return next;
}
function validAvatarValue(value) {
  if (!value) return true;
  if (typeof value !== 'string' || value.length > 450000) return false;
  if (/^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(value)) return true;
  return validHttpUrl(value);
}
function notifyUsers(userIds = [], { orderId = null, type = 'ORDER', title = '', message = '', linkTab = 'orders' } = {}) {
  const uniqueIds = [...new Set((userIds || []).map(Number).filter(id => Number.isInteger(id) && id > 0))];
  if (!uniqueIds.length || !title) return;
  const nowIso = new Date().toISOString();
  const stmt = db.prepare('INSERT INTO notifications(user_id,order_id,type,title,message,link_tab,is_read,created_at) VALUES(?,?,?,?,?,?,0,?)');
  for (const uid of uniqueIds) {
    try { stmt.run(uid, orderId, type, String(title).slice(0, 140), String(message).slice(0, 320), linkTab, nowIso); } catch {}
  }
}

function notifyRoles(roles = [], payload = {}) {
  if (!Array.isArray(roles) || !roles.length) return;
  const placeholders = roles.map(() => '?').join(',');
  const ids = db.prepare(`SELECT id FROM users WHERE role IN (${placeholders}) AND is_active=1`).all(...roles).map(r => r.id);
  notifyUsers(ids, payload);
}

function recordTrackingEvent({ orderId, status = '', label = '', lat = null, lng = null, etaMins = null, note = '', updatedBy = '' }) {
  db.prepare(`INSERT INTO order_tracking_events(order_id,status,location_label,lat,lng,eta_mins,note,updated_by,created_at)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(orderId, status, label, lat, lng, etaMins, note, updatedBy, new Date().toISOString());
}
async function readBody(req) {
  const chunks = []; let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 3_000_000) throw Object.assign(new Error('Request is too large'), { status: 413 });
    chunks.push(chunk);
  }
  if (!size) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Object.assign(new Error('Request body must be valid JSON'), { status: 400 }); }
}
const text = (value, max = 180) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const safeParseArray = (value, fallback = []) => {
  try { const parsed = JSON.parse(value || '[]'); return Array.isArray(parsed) ? parsed : fallback; } catch { return fallback; }
};
const inferModel3d = (category = '', title = '') => {
  const t = `${category} ${title}`.toLowerCase();
  if (t.includes('hoodie') || t.includes('jacket') || t.includes('sweatshirt') || t.includes('pullover') || t.includes('coat')) return 'hoodie';
  if (t.includes('t-shirt') || t.includes('tshirt') || t.includes('tee ') || t.includes('shirt') || t.includes('topwear') || t.includes('polo')) return 'tshirt';
  if (t.includes('jeans') || t.includes('denim') || t.includes('trouser') || t.includes('pant') || t.includes('jogger') || t.includes('chino')) return 'jeans';
  if (t.includes('dress') || t.includes('kurti') || t.includes('saree') || t.includes('gown') || t.includes('lehenga') || t.includes('skirt')) return 'dress';
  if (t.includes('sunglass') || t.includes('eyewear') || t.includes('goggle') || t.includes('shades') || t.includes('glasses')) return 'sunglasses';
  if (t.includes('cap') || t.includes('hat') || t.includes('beanie')) return 'cap';
  if (t.includes('handbag') || t.includes('tote') || t.includes('purse') || t.includes('sling') || t.includes('clutch')) return 'handbag';
  if (t.includes('earbud') || t.includes('tws') || t.includes('airpod') || t.includes('pods')) return 'earbuds';
  if (t.includes('headphone') || t.includes('headset') || t.includes('audio')) return 'headphones';
  if (t.includes('sneaker') || t.includes('shoe') || t.includes('running') || t.includes('boot') || t.includes('sandal')) return 'sneaker';
  if (t.includes('watch') || t.includes('chrono') || t.includes('smartwatch')) return 'watch';
  if (t.includes('band') || t.includes('fitness') || t.includes('tracker')) return 'band';
  if (t.includes('tablet') || t.includes('ipad') || t.includes('tab ')) return 'tablet';
  if (t.includes('smart tv') || t.includes('television') || t.includes('monitor') || t.includes('oled tv') || /\btv\b/.test(t)) return 'tv';
  if (t.includes('phone') || t.includes('mobile') || t.includes('iphone') || t.includes('galaxy')) return 'phone';
  if (t.includes('laptop') || t.includes('macbook') || t.includes('ultrabook') || t.includes('notebook pc')) return 'laptop';
  if (t.includes('camera') || t.includes('dslr') || t.includes('lens')) return 'camera';
  if (t.includes('speaker') || t.includes('soundbar') || t.includes('woofer')) return 'speaker';
  if (t.includes('backpack') || t.includes('rucksack') || t.includes('bag')) return 'backpack';
  if (t.includes('lamp') || t.includes('light') || t.includes('bulb')) return 'lamp';
  if (t.includes('firstaid') || t.includes('first-aid') || t.includes('first aid') || t.includes('oximeter') || t.includes('thermometer') || t.includes('bandage') || t.includes('antiseptic') || t.includes('bp monitor')) return 'firstaid';
  if (t.includes('medicine') || t.includes('tablet') || t.includes('capsule') || t.includes('syrup') || t.includes('pharma') || t.includes('medical') || t.includes('vitamin') || t.includes('dolo') || t.includes('inhaler')) return 'medicine';
  if (t.includes('perfume') || t.includes('fragrance') || t.includes('cologne') || t.includes('deo')) return 'perfume';
  if (t.includes('bottle') || t.includes('flask') || t.includes('thermos') || t.includes('sipper')) return 'bottle';
  if (t.includes('chair') || t.includes('sofa') || t.includes('stool')) return 'chair';
  if (t.includes('book') || t.includes('novel') || t.includes('diary')) return 'book';
  if (t.includes('skin') || t.includes('beauty') || t.includes('serum') || t.includes('cream') || t.includes('glow')) return 'skincare';
  if (t.includes('fashion') || t.includes('cloth') || t.includes('apparel')) return 'tshirt';
  return 'box';
};
function validProductImage(value) {
  const s = typeof value === 'string' ? value.trim() : '';
  if (!s) return false;
  if (/^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]{10,450000}$/i.test(s)) return true;
  try {
    const u = new URL(s);
    return ['http:', 'https:'].includes(u.protocol);
  } catch {
    return false;
  }
}
const cleanImageStr = (v) => (typeof v === 'string' ? v.trim().slice(0, 450000) : '');
const normalizeProductImages = (body) => {
  const list = [];
  const push = (val) => {
    const s = cleanImageStr(val);
    if (s && !list.includes(s) && list.length < 5) list.push(s);
  };
  push(body.image);
  if (Array.isArray(body.images)) body.images.forEach(push);
  [body.image2, body.image3, body.image4, body.image5].forEach(push);
  return list;
};
const productFields = (body) => {
  const rawDc = body.deliveryCharge !== undefined ? body.deliveryCharge : body.delivery_charge;
  const delivery_charge = (rawDc === '' || rawDc === null || rawDc === undefined) ? null : Number(rawDc);
  const images = normalizeProductImages(body);
  const is_instant = (body.isInstant === true || body.isInstant === 'true' || body.isInstant === 'on' || Number(body.is_instant) === 1) ? 1 : 0;
  const rawMins = Number(body.instantMins ?? body.instant_mins ?? 15);
  const instant_mins = Number.isFinite(rawMins) && rawMins >= 5 && rawMins <= 90 ? Math.round(rawMins) : 15;
  const requires_rx = (body.requiresRx === true || body.requiresRx === 'true' || body.requiresRx === 'on' || Number(body.requires_rx) === 1) ? 1 : 0;
  const rawVars = Array.isArray(body.variants)
    ? body.variants
    : String(body.variants || '').split(',').map(v => v.trim()).filter(Boolean);
  const variants = [...new Set(rawVars.map(v => text(v, 32)).filter(Boolean))].slice(0, 12);
  return {
    title: text(body.title, 120),
    brand: text(body.brand, 60) || 'SHOPNEX',
    description: text(body.description, 1200),
    price: Number(body.price),
    mrp: Number(body.mrp),
    category: text(body.category, 60),
    stock: Math.floor(Number(body.stock)),
    image: images[0] || cleanImageStr(body.image),
    images,
    variants,
    badge: text(body.badge, 30),
    model3d: text(body.model3d, 30) || inferModel3d(body.category, body.title),
    assured: body.assured === false ? 0 : 1,
    flipkart_url: text(body.flipkartUrl ?? body.flipkart_url, 700),
    delivery_charge,
    is_instant,
    instant_mins,
    requires_rx,
  };
};
function validHttpUrl(value) {
  if (!value) return true;
  try { const u = new URL(value); return ['http:', 'https:'].includes(u.protocol); } catch { return false; }
}
function validProduct(p) {
  return p.title && p.category && p.description && validProductImage(p.image) &&
    p.images.every(validProductImage) && validHttpUrl(p.flipkart_url) &&
    Number.isFinite(p.price) && p.price >= 0 &&
    Number.isFinite(p.mrp) && p.mrp >= p.price && Number.isInteger(p.stock) && p.stock >= 0 &&
    (p.delivery_charge === null || (Number.isFinite(p.delivery_charge) && p.delivery_charge >= 0));
}
const productRow = (row) => {
  const extraImages = safeParseArray(row.images_json, []).filter(x => typeof x === 'string' && x.trim());
  const images = [];
  if (row.image) images.push(row.image);
  for (const img of extraImages) {
    if (!images.includes(img) && images.length < 5) images.push(img);
  }
  const savedVariants = safeParseArray(row.variants_json, []).filter(x => typeof x === 'string' && x.trim());
  const variants = savedVariants.length
    ? savedVariants
    : (row.category === 'Fashion' ? ['S', 'M', 'L', 'XL'] : (row.category === 'Mobiles & Tech' && (row.model3d === 'phone' || row.model3d === 'tablet') ? ['128GB', '256GB', '512GB'] : []));
  return {
    ...row,
    images,
    variants,
    rating: Number(row.rating),
    price: Number(row.price),
    mrp: Number(row.mrp),
    stock: Number(row.stock),
    reviews: Number(row.reviews),
    assured: Boolean(row.assured ?? 1),
    is_instant: Boolean(row.is_instant),
    instant_mins: Number(row.instant_mins ?? 15),
    requires_rx: Boolean(row.requires_rx),
    approval_status: row.approval_status || 'APPROVED',
    review_note: row.review_note || '',
    delivery_charge: row.delivery_charge === null || row.delivery_charge === undefined || row.delivery_charge === '' ? null : Number(row.delivery_charge),
    colors: safeParseArray(row.colors_json, [{ name: 'Royal Blue', hex: '#2874f0' }, { name: 'Obsidian', hex: '#1e2638' }]),
    specs: safeParseArray(row.specs_json, []),
    highlights: safeParseArray(row.highlights_json, []),
  };
};
function haversineKm(lat1, lng1, lat2, lng2) {
  if (![lat1, lng1, lat2, lng2].every(Number.isFinite)) return null;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return Number((2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))).toFixed(2));
}
const estimateEtaMins = (km) => (!Number.isFinite(km) ? 20 : Math.max(1, Math.min(240, Math.round((km / 22) * 60) + 2)));

function coordsForPincode(pincode = '560001') {
  const clean = String(pincode).replace(/\D/g, '').padEnd(6, '0');
  // Specific MP / central India PIN prefixes (45-48 = Madhya Pradesh, not Mumbai!)
  const p2 = clean.slice(0, 2);
  let baseLat, baseLng, hubLabel;
  if (['45', '46', '47', '48'].includes(p2)) {
    const mpCenters = {
      '45': [22.7196, 75.8577, 'Indore Hub'],
      '46': [23.2599, 77.4126, 'Bhopal Hub'],
      '47': [26.2183, 78.1828, 'Gwalior Hub'],
      '48': [23.1815, 79.9864, 'Jabalpur / Katni Hub'],
    };
    [baseLat, baseLng, hubLabel] = mpCenters[p2];
  } else {
    const centers = {
      '1': [28.6139, 77.2090, 'New Delhi Hub'],
      '2': [26.8467, 80.9462, 'Lucknow Hub'],
      '3': [26.9124, 75.7873, 'Jaipur Hub'],
      '4': [19.0760, 72.8777, 'Mumbai Central Hub'],
      '5': [12.9716, 77.5946, 'Bengaluru Fulfillment Hub'],
      '6': [13.0827, 80.2707, 'Chennai Express Hub'],
      '7': [22.5726, 88.3639, 'Kolkata East Hub'],
      '8': [25.5941, 85.1376, 'Patna Regional Hub'],
      '9': [30.7333, 76.7794, 'Chandigarh North Hub'],
    };
    [baseLat, baseLng, hubLabel] = centers[clean[0]] || [23.1815, 79.9864, 'SHOPNEX Express Hub'];
  }
  const d1 = ((Number(clean.slice(2, 4)) % 20) - 10) * 0.004;
  const d2 = ((Number(clean.slice(4, 6)) % 20) - 10) * 0.004;
  return {
    hubLat: Number((baseLat - 0.022).toFixed(5)),
    hubLng: Number((baseLng - 0.026).toFixed(5)),
    destLat: Number((baseLat + d1 + 0.015).toFixed(5)),
    destLng: Number((baseLng + d2 + 0.018).toFixed(5)),
    hubLabel,
  };
}

function findNearestActiveHub(targetLat, targetLng, fallbackPincode = '452001') {
  const hubs = db.prepare('SELECT * FROM hubs WHERE is_active=1 ORDER BY id DESC').all();
  if (hubs.length) {
    let best = hubs[0];
    let bestDist = Infinity;
    for (const h of hubs) {
      const d = haversineKm(targetLat, targetLng, Number(h.lat), Number(h.lng));
      if (Number.isFinite(d) && d < bestDist) {
        bestDist = d;
        best = h;
      }
    }
    return {
      hubId: best.id,
      hubName: best.name,
      hubAddress: [best.address, best.city, best.pincode].filter(Boolean).join(', '),
      hubLat: Number(best.lat),
      hubLng: Number(best.lng),
      distanceKm: Number.isFinite(bestDist) ? bestDist : null,
    };
  }
  const c = coordsForPincode(fallbackPincode);
  return {
    hubId: null,
    hubName: c.hubLabel,
    hubAddress: fallbackPincode,
    hubLat: c.hubLat,
    hubLng: c.hubLng,
    distanceKm: null,
  };
}

// Backfill coordinates for any existing orders created before live tracking was added
const ordersWithoutCoords = db.prepare('SELECT id, address_json, status FROM orders WHERE dest_lat IS NULL').all();
const backfillOrderCoords = db.prepare('UPDATE orders SET dp_lat=?, dp_lng=?, dp_location_label=?, dp_eta_mins=?, dp_updated_at=?, dest_lat=?, dest_lng=? WHERE id=?');
for (const ord of ordersWithoutCoords) {
  let pin = '560001';
  try { pin = JSON.parse(ord.address_json || '{}').pincode || '560001'; } catch {}
  const c = coordsForPincode(pin);
  const atDest = ord.status === 'DELIVERED';
  const mid = ord.status === 'SHIPPED';
  const lat = atDest ? c.destLat : mid ? Number(((c.hubLat + c.destLat) / 2).toFixed(5)) : c.hubLat;
  const lng = atDest ? c.destLng : mid ? Number(((c.hubLng + c.destLng) / 2).toFixed(5)) : c.hubLng;
  const label = atDest ? 'Delivered at Customer Address' : mid ? 'Out for Delivery · In Transit' : c.hubLabel;
  backfillOrderCoords.run(lat, lng, label, atDest ? 0 : mid ? 15 : 40, new Date().toISOString(), c.destLat, c.destLng, ord.id);
}

const canManageAnyProduct = (user) => ['manager', 'admin'].includes(user.role);

function ensureUserReferralCode(userId) {
  const row = db.prepare('SELECT id, referral_code FROM users WHERE id=?').get(userId);
  if (!row) return '';
  if (row.referral_code) return row.referral_code;
  const code = `SNX${userId}${randomBytes(2).toString('hex').toUpperCase()}`;
  db.prepare('UPDATE users SET referral_code=? WHERE id=?').run(code, userId);
  return code;
}

function processReferralOnNewUser(newUserId, newUserName, rawRefCode) {
  const cleanRef = text(rawRefCode, 40).toUpperCase();
  if (!cleanRef) return null;
  const referrer = db.prepare('SELECT id, name FROM users WHERE UPPER(referral_code)=? AND is_active=1').get(cleanRef);
  if (!referrer || referrer.id === newUserId) return null;
  const already = db.prepare('SELECT id FROM referrals WHERE referee_id=?').get(newUserId);
  if (already) return null;
  const couponCode = `REF20-${newUserId}${randomBytes(2).toString('hex').toUpperCase()}`;
  try {
    db.prepare('INSERT INTO referrals(referrer_id,referee_id,coupon_code,discount_pct,max_discount,is_used) VALUES(?,?,?,?,?,0)')
      .run(referrer.id, newUserId, couponCode, 20, 2000);
    db.prepare('UPDATE users SET referred_by=? WHERE id=?').run(referrer.id, newUserId);
    db.prepare(`INSERT INTO notifications(user_id,role_target,order_id,type,title,message,link_tab,is_read,created_at)
      VALUES(?,'',NULL,'REFERRAL',?,?, 'account',0,?)`)
      .run(referrer.id, '🎁 20% OFF Referral Coupon Earned!', `${newUserName} created a new account using your referral! Use coupon ${couponCode} for 20% OFF.`, new Date().toISOString());
    return couponCode;
  } catch {
    return null;
  }
}

function evaluateCoupon(code, subtotal, userId = null) {
  const clean = String(code || '').trim().toUpperCase();
  const fest = getFestivalConfig();
  const festCode = String(fest.couponCode || '').trim().toUpperCase();
  if (!clean) {
    if (fest.festivalId !== 'default' && fest.autoApply && festCode && Number(fest.discountPct) > 0) {
      const maxD = Number(fest.maxDiscount || 2000);
      return { code: festCode, discount: Math.min(Math.round(subtotal * (Number(fest.discountPct) / 100)), maxD) };
    }
    return { code: '', discount: 0 };
  }
  const refRow = db.prepare('SELECT id,referrer_id,discount_pct,max_discount,is_used FROM referrals WHERE UPPER(coupon_code)=?').get(clean);
  if (refRow) {
    if (!userId || refRow.referrer_id !== userId) {
      throw Object.assign(new Error('This referral coupon belongs to another customer account.'), { status: 403 });
    }
    if (refRow.is_used) {
      throw Object.assign(new Error('This referral coupon has already been used.'), { status: 400 });
    }
    return { code: clean, discount: Math.min(Math.round(subtotal * (Number(refRow.discount_pct || 20) / 100)), Number(refRow.max_discount || 2000)), referralId: refRow.id };
  }
  if (fest.festivalId !== 'default' && festCode && clean === festCode && Number(fest.discountPct) > 0) {
    const maxD = Number(fest.maxDiscount || 2000);
    return { code: clean, discount: Math.min(Math.round(subtotal * (Number(fest.discountPct) / 100)), maxD) };
  }
  if (clean === 'SHOPNEX10') return { code: clean, discount: Math.min(Math.round(subtotal * 0.1), 1500) };
  if (clean === 'FLIP3D' && subtotal >= 1500) return { code: clean, discount: 250 };
  if (clean === 'WELCOME50' && subtotal >= 500) return { code: clean, discount: 50 };
  throw Object.assign(new Error('Invalid or inapplicable promo code. Try SHOPNEX10, FLIP3D, or WELCOME50.'), { status: 400 });
}

function createSessionForUser(userId) {
  const token = randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,?)').run(digest(token), userId, Date.now() + 7 * 86400000);
  return token;
}

function getLanUrls(activePort) {
  const urls = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const info of list || []) {
      if (info.family === 'IPv4' && !info.internal) urls.push(`http://${info.address}:${activePort}`);
    }
  }
  return urls;
}

function queryShoppingAssistant(rawText) {
  const q = String(rawText || '').toLowerCase().trim();
  if (!q) return { reply: 'Hi! Mujhse kuch bhi pooch sakte ho — jaise "₹5,000 ke andar best smartwatch dikhao" ya "best headphones under 3000".', products: [] };

  if (/\b(support|complaint|shikayat|problem|issue|agent|admin|manager|care|madad)\b/.test(q)) {
    return {
      reply: 'Aap seedha **Admin & Manager Customer Support** ko message bhej sakte ho! Neeche button dabayein aur apna message ya Order ID likh kar bhejein — hamari team turant reply karegi.',
      products: [],
      quickAction: { label: '🎧 Open Customer Support Chat', action: 'support' },
    };
  }
  if (/\b(track|kaha|where|location|delivery status|order status|pahcha|pahocha)\b/.test(q) && /\b(order|product|parcel|item|delivery|mera|my)\b/.test(q)) {
    return {
      reply: 'Apna order aur Delivery Boy ki live location dekhne ke liye upar **My Orders** par click karein aur **📍 Track Product Live** kholein!',
      products: [],
      quickAction: { label: '📦 Open My Orders & Live Map', action: 'orders' },
    };
  }
  if (/\b(return|replace|replacement|exchange|refund|wapas)\b/.test(q)) {
    return {
      reply: 'Har delivered order par **7-Day Free Return / Replacement** milta hai! **My Orders** me jaakar delivered order par **🔄 Request Return / Replacement** dabayein — hamara Delivery Partner ghar se pickup karega.',
      products: [],
      quickAction: { label: '🔄 View Delivered Orders', action: 'orders' },
    };
  }

  const parseAmount = (numStr, kFlag) => {
    const val = Number(String(numStr).replace(/,/g, ''));
    if (!Number.isFinite(val) || val <= 0) return null;
    return kFlag ? val * 1000 : val;
  };
  let minPrice = 0;
  let maxPrice = Infinity;
  const rangeMatch = q.match(/(\d[\d,]*)\s*(k)?\s*(?:se|to|-)\s*(\d[\d,]*)\s*(k)?/);
  const maxMatch = q.match(/(?:under|below|less than|upto|up to|max|within|andar|neeche|niche|kam)\s*(?:rs\.?|inr|₹)?\s*(\d[\d,]*)\s*(k)?/)
    || q.match(/(?:rs\.?|inr|₹)?\s*(\d[\d,]*)\s*(k)?\s*(?:ke\s+(?:andar|neeche|niche)|se\s+kam|under|below|tak|me|mein)\b/);
  const minMatch = q.match(/(?:above|over|more than|min|upar|zyada|jyada)\s*(?:rs\.?|inr|₹)?\s*(\d[\d,]*)\s*(k)?/);
  if (rangeMatch) {
    const a = parseAmount(rangeMatch[1], rangeMatch[2]);
    const b = parseAmount(rangeMatch[3], rangeMatch[4]);
    if (a && b) { minPrice = Math.min(a, b); maxPrice = Math.max(a, b); }
  } else {
    if (maxMatch) maxPrice = parseAmount(maxMatch[1], maxMatch[2]) ?? Infinity;
    if (minMatch) minPrice = parseAmount(minMatch[1], minMatch[2]) ?? 0;
  }

  const synonymGroups = [
    ['smartwatch', 'watch', 'watches', 'ghadi', 'wrist', 'smart watch'],
    ['band', 'fitness', 'tracker'],
    ['headphone', 'headphones', 'earphone', 'earphones', 'earbud', 'earbuds', 'audio', 'neckband', 'hedphone'],
    ['speaker', 'speakers', 'bluetooth speaker', 'sound'],
    ['phone', 'phones', 'mobile', 'mobiles', 'smartphone', '5g', 'nexphone'],
    ['laptop', 'laptops', 'notebook', 'ultrabook', 'computer', 'macbook', 'pc'],
    ['camera', 'cameras', 'dslr', 'mirrorless', 'vlog'],
    ['shoe', 'shoes', 'sneaker', 'sneakers', 'footwear', 'joota', 'running'],
    ['bag', 'bags', 'backpack', 'school bag'],
    ['lamp', 'light', 'desk lamp', 'home'],
    ['cream', 'serum', 'skincare', 'beauty', 'face', 'glow'],
  ];
  const qWords = new Set(q.replace(/[₹,?!.]/g, ' ').split(/\s+/).filter(Boolean));
  const matchedTokens = new Set();
  for (const grp of synonymGroups) {
    if (grp.some(w => (w.includes(' ') ? q.includes(w) : qWords.has(w)))) {
      for (const w of grp) matchedTokens.add(w);
    }
  }
  const stopWords = new Set(['best', 'top', 'good', 'accha', 'acha', 'badiya', 'badhiya', 'sasta', 'cheap', 'cheapest', 'under', 'below', 'above', 'over', 'andar', 'neeche', 'niche', 'kam', 'dikhao', 'dikha', 'batao', 'chahiye', 'chaiye', 'mujhe', 'show', 'find', 'for', 'the', 'and', 'with', 'ke', 'ki', 'ka', 'se', 'me', 'mein', 'rs', 'inr', 'deal', 'deals', 'offer', 'offers', 'discount', 'product', 'products', '3d']);
  for (const word of qWords) {
    if (word.length >= 3 && !/^\d+k?$/.test(word) && !stopWords.has(word)) matchedTokens.add(word);
  }

  const allProds = db.prepare("SELECT * FROM products WHERE is_active=1 AND COALESCE(approval_status,'APPROVED')='APPROVED' ORDER BY stock DESC, rating DESC").all().map(productRow);
  const scored = allProds.map(p => {
    const core = `${p.title} ${p.brand} ${p.category} ${p.model3d}`.toLowerCase();
    const desc = String(p.description || '').toLowerCase();
    let kwHits = 0;
    for (const tok of matchedTokens) {
      if (core.includes(tok)) kwHits += 3;
      else if (desc.includes(tok)) kwHits += 1;
    }
    const disc = p.mrp > p.price ? ((p.mrp - p.price) / p.mrp) * 100 : 0;
    return { p, kwHits, disc };
  });

  const wantCheap = /\b(sasta|cheap|cheapest|budget|lowest|kam)\b/.test(q);
  const wantDeal = /\b(deal|deals|offer|offers|discount|sale|off)\b/.test(q);

  let pool = matchedTokens.size > 0 ? scored.filter(x => x.kwHits > 0) : scored;
  const kwMatchedPool = pool;
  pool = pool.filter(x => x.p.price >= minPrice && x.p.price <= maxPrice);

  const sortPool = (arr) => arr.sort((a, b) => {
    if (b.kwHits !== a.kwHits) return b.kwHits - a.kwHits;
    if (wantCheap) return a.p.price - b.p.price;
    if (wantDeal) return b.disc - a.disc;
    return (b.p.rating - a.p.rating) || (b.p.reviews - a.p.reviews);
  });

  sortPool(pool);
  if (pool.length) {
    const top = pool.slice(0, 4).map(x => x.p);
    const budgetText = Number.isFinite(maxPrice) ? ` ₹${maxPrice.toLocaleString('en-IN')} ke andar` : '';
    return {
      reply: `Yeh rahe${budgetText} top ${top.length} matching 3D products — kisi par bhi click karke 3D ya AR me dekho:`,
      products: top,
    };
  }

  if (kwMatchedPool.length) {
    sortPool(kwMatchedPool);
    const closest = kwMatchedPool.sort((a, b) => a.p.price - b.p.price).slice(0, 3).map(x => x.p);
    return {
      reply: `Exact ₹${maxPrice.toLocaleString('en-IN')} ke andar yeh product nahi mila, par sabse kareeb aur popular options ye hain:`,
      products: closest,
    };
  }

  const fallback = scored.filter(x => x.p.price <= maxPrice).sort((a, b) => b.p.rating - a.p.rating).slice(0, 4).map(x => x.p);
  return {
    reply: fallback.length
      ? `Is budget me hamare top rated 3D picks ye hain:`
      : `Is query ke liye abhi exact match nahi mila — hamare sabse trending 3D products dekhein:`,
    products: (fallback.length ? fallback : scored.slice(0, 4).map(x => x.p)),
  };
}

async function api(req, res, url) {
  const path = url.pathname;
  const method = req.method;

  if (path === '/api/health' && method === 'GET') {
    db.prepare('SELECT 1').get();
    return sendJson(res, 200, { ok: true, database: 'sqlite', status: 'up', node: process.version, uptime: Math.round(process.uptime()) });
  }
  if (path === '/api/network-info' && method === 'GET') {
    const ip = getClientIp(req);
    const isLocal = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
    const viewer = getAuth(req);
    const isStaff = viewer && ['admin', 'manager', 'seller', 'delivery'].includes(viewer.role);
    if (!isLocal && !isStaff) {
      return sendJson(res, 200, { port: null, lanUrls: [] });
    }
    const activePort = Number(url.port) || Number(process.env.PORT) || 3000;
    return sendJson(res, 200, { port: activePort, lanUrls: getLanUrls(activePort) });
  }
  if (path === '/api/assistant/chat' && method === 'POST') {
    if (!enforceRateLimit(res, 'ai:ip', getClientIp(req), 45, 5 * 60000, 'Too many assistant queries.')) return;
    const body = await readBody(req);
    return sendJson(res, 200, queryShoppingAssistant(text(body.message, 400)));
  }

  // Dedicated Admin Panel status & first-time Super Admin bootstrap
  if (path === '/api/admin/status' && method === 'GET') {
    const adminCount = db.prepare("SELECT COUNT(*) AS count FROM users WHERE role='admin'").get().count;
    return sendJson(res, 200, { needsBootstrap: adminCount === 0 });
  }
  if (path === '/api/admin/bootstrap' && method === 'POST') {
    const adminCount = db.prepare("SELECT COUNT(*) AS count FROM users WHERE role='admin'").get().count;
    if (adminCount > 0) return fail(res, 403, 'Super Admin account already exists. Please sign in.');
    const body = await readBody(req);
    const name = text(body.name, 100);
    const email = text(body.email, 180).toLowerCase();
    const password = String(body.password || '');
    if (!name || !email.includes('@') || password.length < 8) {
      return fail(res, 400, 'Enter Admin name, valid email, and a password of at least 8 characters.');
    }
    try {
      const result = db.prepare("INSERT INTO users(name,email,password_hash,role,is_active) VALUES(?,?,?,'admin',1)").run(name, email, passwordHash(password));
      const token = createSessionForUser(result.lastInsertRowid);
      const user = db.prepare('SELECT id,name,email,role,phone,is_active FROM users WHERE id=?').get(result.lastInsertRowid);
      return sendJson(res, 201, { token, user: publicUser(user) });
    } catch (err) {
      if (String(err.message).includes('UNIQUE')) return fail(res, 409, 'An account with this email already exists.');
      throw err;
    }
  }
  if (path === '/api/admin/login' && method === 'POST') {
    const ip = getClientIp(req);
    if (!enforceRateLimit(res, 'adminLogin:ip', ip, 25, 15 * 60000, 'Too many login attempts from your IP.')) return;
    const body = await readBody(req);
    const email = text(body.email, 180).toLowerCase();
    if (!enforceRateLimit(res, 'adminLogin:acct', `${ip}:${email}`, 8, 15 * 60000, 'Too many failed Admin login attempts.')) return;
    const user = db.prepare('SELECT * FROM users WHERE email=?').get(email);
    if (!user || !checkPassword(String(body.password || ''), user.password_hash)) return fail(res, 401, 'Invalid Admin email or password.');
    if (!user.is_active) return fail(res, 403, 'This account is deactivated.');
    if (user.role !== 'admin') return fail(res, 403, 'Access denied. Only Administrator accounts can enter the Admin Panel.');
    const token = createSessionForUser(user.id);
    return sendJson(res, 200, { token, user: publicUser(user) });
  }

  if (path === '/api/serviceability' && method === 'GET') {
    const pin = text(url.searchParams.get('pincode') || '', 10).replace(/\D/g, '');
    if (!/^\d{6}$/.test(pin)) return fail(res, 400, 'Enter a valid 6-digit Indian PIN code.');
    const zoneMap = {
      '1': ['New Delhi / NCR', 1], '2': ['Lucknow / North', 2], '3': ['Jaipur / West', 2],
      '4': ['Mumbai / Pune', 1], '5': ['Bengaluru / Hyderabad', 1], '6': ['Chennai / Kochi', 2],
      '7': ['Kolkata / East', 2], '8': ['Patna / Ranchi', 3], '9': ['Army / Special Post', 4],
    };
    const [city, days] = zoneMap[pin[0]] || ['India Express Hub', 2];
    const deliveryDate = new Date(Date.now() + days * 86400000).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' });
    return sendJson(res, 200, {
      pincode: pin, city, serviceable: true, days,
      etaText: days === 1 ? `Delivery by Tomorrow, ${deliveryDate}` : `Delivery by ${deliveryDate} (${days} days)`,
      codAvailable: true, replacementDays: 7,
    });
  }

  if (path === '/api/products' && method === 'GET') {
    const term = text(url.searchParams.get('q') || '', 90);
    const category = text(url.searchParams.get('category') || '', 60);
    const instantOnly = url.searchParams.get('instant') === '1' ? 1 : 0;
    const rows = db.prepare(`SELECT id,title,brand,description,price,mrp,category,rating,reviews,stock,image,images_json,variants_json,badge,model3d,colors_json,specs_json,highlights_json,assured,is_instant,instant_mins,requires_rx,flipkart_url,delivery_charge,approval_status,review_note
      FROM products WHERE is_active=1 AND COALESCE(approval_status,'APPROVED')='APPROVED' AND (?=0 OR COALESCE(is_instant,0)=1) AND (?='' OR category=?) AND (?='' OR title LIKE ? OR description LIKE ? OR category LIKE ? OR brand LIKE ?)
      ORDER BY created_at DESC,id`).all(instantOnly, category, category, term, `%${term}%`, `%${term}%`, `%${term}%`, `%${term}%`);
    return sendJson(res, 200, {
      products: rows.map(productRow),
      categories: [...new Set(db.prepare("SELECT category FROM products WHERE is_active=1 AND COALESCE(approval_status,'APPROVED')='APPROVED' ORDER BY category").all().map(x => x.category))],
    });
  }

  const singleProductMatch = path.match(/^\/api\/products\/(\d+)$/);
  if (singleProductMatch && method === 'GET') {
    const id = Number(singleProductMatch[1]);
    const row = db.prepare(`SELECT id,title,brand,description,price,mrp,category,rating,reviews,stock,image,images_json,variants_json,badge,model3d,colors_json,specs_json,highlights_json,assured,is_instant,instant_mins,requires_rx,flipkart_url,delivery_charge,approval_status,review_note
      FROM products WHERE id=? AND is_active=1 AND COALESCE(approval_status,'APPROVED')='APPROVED'`).get(id);
    if (!row) return fail(res, 404, 'Product not found.');
    const reviews = db.prepare('SELECT id,user_name,rating,title,comment,images_json,verified_purchase,created_at FROM reviews WHERE product_id=? ORDER BY created_at DESC LIMIT 30').all(id)
      .map(r => ({ ...r, images: safeParseArray(r.images_json) }));
    const questions = db.prepare('SELECT id,user_name,question,answer,answered_by,answered_role,answered_at,created_at FROM product_questions WHERE product_id=? ORDER BY id DESC LIMIT 30').all(id);
    return sendJson(res, 200, { product: productRow(row), reviews, questions });
  }

  const qaPostMatch = path.match(/^\/api\/products\/(\d+)\/questions$/);
  if (qaPostMatch && method === 'POST') {
    const authUser = getAuth(req);
    if (!authUser) return fail(res, 401, 'Please sign in to ask a question.');
    const pid = Number(qaPostMatch[1]);
    const prod = db.prepare('SELECT id,title,seller_id FROM products WHERE id=? AND is_active=1').get(pid);
    if (!prod) return fail(res, 404, 'Product not found.');
    const body = await readBody(req);
    const question = text(body.question, 300);
    if (question.length < 5) return fail(res, 400, 'Please enter a clear question (at least 5 characters).');
    const r = db.prepare('INSERT INTO product_questions(product_id,user_id,user_name,question) VALUES(?,?,?,?)')
      .run(pid, authUser.id, authUser.name, question);
    notifyRoles(['admin', 'manager'], {
      type: 'QA',
      title: `❓ New Product Question on ${prod.title}`,
      message: `${authUser.name} asked: "${question}"`,
      linkTab: 'products',
    });
    return sendJson(res, 201, { ok: true, id: r.lastInsertRowid });
  }

  const qaAnsMatch = path.match(/^\/api\/questions\/(\d+)\/answer$/);
  if (qaAnsMatch && method === 'POST') {
    const authUser = getAuth(req);
    if (!authUser) return fail(res, 401, 'Sign in to answer this question.');
    const qid = Number(qaAnsMatch[1]);
    const qRow = db.prepare('SELECT id,product_id,user_id,question FROM product_questions WHERE id=?').get(qid);
    if (!qRow) return fail(res, 404, 'Question not found.');
    const body = await readBody(req);
    const answer = text(body.answer, 400);
    if (answer.length < 2) return fail(res, 400, 'Enter an answer.');
    const nowIso = new Date().toISOString();
    db.prepare('UPDATE product_questions SET answer=?,answered_by=?,answered_role=?,answered_at=? WHERE id=?')
      .run(answer, authUser.name, authUser.role, nowIso, qid);
    if (qRow.user_id !== authUser.id) {
      notifyUsers([qRow.user_id], {
        type: 'QA',
        title: `💬 Your Product Question Was Answered!`,
        message: `${authUser.name} answered: "${answer}"`,
        linkTab: 'overview',
      });
    }
    return sendJson(res, 200, { ok: true });
  }

  if (path === '/api/wishlist/sync' && method === 'POST') {
    const authUser = getAuth(req);
    if (!authUser) return fail(res, 401, 'Sign in to sync wishlist.');
    const body = await readBody(req);
    const ids = Array.isArray(body.productIds) ? [...new Set(body.productIds.map(Number).filter(n => Number.isInteger(n) && n > 0))].slice(0, 60) : [];
    db.prepare('DELETE FROM wishlists WHERE user_id=?').run(authUser.id);
    const insWish = db.prepare('INSERT OR IGNORE INTO wishlists(user_id,product_id,saved_price) VALUES(?,?,?)');
    for (const pid of ids) {
      const pRow = db.prepare('SELECT price FROM products WHERE id=?').get(pid);
      if (pRow) insWish.run(authUser.id, pid, Number(pRow.price));
    }
    return sendJson(res, 200, { ok: true, count: ids.length });
  }

  const reviewMatch = path.match(/^\/api\/products\/(\d+)\/reviews$/);
  if (reviewMatch && method === 'POST') {
    const authUser = getAuth(req);
    if (!authUser) return fail(res, 401, 'Please sign in to post a review.');
    if (!enforceRateLimit(res, 'review:user', String(authUser.id), 15, 15 * 60000, 'Too many review submissions.')) return;
    const id = Number(reviewMatch[1]);
    const prod = db.prepare('SELECT id,rating,reviews FROM products WHERE id=? AND is_active=1').get(id);
    if (!prod) return fail(res, 404, 'Product not found.');
    const alreadyReviewed = db.prepare('SELECT id FROM reviews WHERE product_id=? AND user_id=? LIMIT 1').get(id, authUser.id);
    if (alreadyReviewed) return fail(res, 409, 'You have already submitted a review for this product.');
    const body = await readBody(req);
    const rating = Math.round(Number(body.rating));
    const title = text(body.title, 100);
    const comment = text(body.comment, 600);
    const rawImgs = Array.isArray(body.images) ? body.images : [];
    const cleanImgs = rawImgs.map(u => cleanImageStr(u)).filter(u => u && validProductImage(u)).slice(0, 3);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5 || !comment) return fail(res, 400, 'Select a star rating (1-5) and write your review.');
    const purchased = Boolean(db.prepare("SELECT 1 FROM orders o JOIN order_items i ON i.order_id=o.id WHERE o.user_id=? AND i.product_id=? AND o.status!='CANCELLED' LIMIT 1").get(authUser.id, id));
    const coinsReward = purchased ? 10 : 0;
    db.prepare('INSERT INTO reviews(product_id,user_id,user_name,rating,title,comment,images_json,verified_purchase) VALUES(?,?,?,?,?,?,?,?)')
      .run(id, authUser.id, authUser.name, rating, title || (purchased ? 'Verified Buyer Review' : 'Customer Review'), comment, JSON.stringify(cleanImgs), purchased ? 1 : 0);
    const nextReviews = Number(prod.reviews) + 1;
    const nextRating = Number((((Number(prod.rating) * Number(prod.reviews)) + rating) / nextReviews).toFixed(1));
    db.prepare('UPDATE products SET rating=?,reviews=? WHERE id=?').run(nextRating, nextReviews, id);
    if (coinsReward > 0) db.prepare('UPDATE users SET super_coins=super_coins+? WHERE id=?').run(coinsReward, authUser.id);
    const nextCoins = Number(db.prepare('SELECT super_coins FROM users WHERE id=?').get(authUser.id)?.super_coins ?? 0);
    return sendJson(res, 201, { ok: true, rating: nextRating, reviews: nextReviews, superCoins: nextCoins, verifiedPurchase: purchased, superCoinsAwarded: coinsReward });
  }

  if (path === '/api/payment-config' && method === 'GET') {
    return sendJson(res, 200, { ...getPaymentConfig(), instantHub: getInstantHubConfig(), festival: getFestivalConfig(), coinValueInr: 1, maxCoinDiscountPct: 50 });
  }
  if (path === '/api/festival' && method === 'GET') {
    return sendJson(res, 200, { festival: getFestivalConfig() });
  }

  if (path === '/api/instant-check' && method === 'GET') {
    const hub = getInstantHubConfig();
    const rawLat = url.searchParams.get('lat');
    const rawLng = url.searchParams.get('lng');
    const pin = text(url.searchParams.get('pincode') || '', 12);
    const lat = rawLat !== null && rawLat !== '' ? Number(rawLat) : NaN;
    const lng = rawLng !== null && rawLng !== '' ? Number(rawLng) : NaN;
    if (Number.isFinite(lat) && Number.isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180) {
      const distanceKm = haversineKm(lat, lng, hub.hubLat, hub.hubLng);
      const available = distanceKm <= hub.maxKm;
      const etaMins = available ? Math.max(8, Math.min(18, Math.round(7 + distanceKm * 4))) : null;
      return sendJson(res, 200, { available, distanceKm, maxKm: hub.maxKm, etaMins, ...hub });
    }
    if (pin && pin === hub.hubPincode) {
      return sendJson(res, 200, { available: true, distanceKm: 0.8, maxKm: hub.maxKm, etaMins: 10, ...hub });
    }
    if (pin) {
      const c = coordsForPincode(pin);
      const distanceKm = haversineKm(c.destLat, c.destLng, hub.hubLat, hub.hubLng);
      const available = distanceKm <= hub.maxKm;
      const etaMins = available ? Math.max(8, Math.min(18, Math.round(7 + distanceKm * 4))) : null;
      return sendJson(res, 200, { available, distanceKm, maxKm: hub.maxKm, etaMins, ...hub });
    }
    return sendJson(res, 200, { available: true, distanceKm: null, maxKm: hub.maxKm, etaMins: 12, ...hub });
  }

  if (path === '/api/auth/login' && method === 'POST') {
    const ip = getClientIp(req);
    if (!enforceRateLimit(res, 'login:ip', ip, 30, 15 * 60000, 'Too many login attempts from your IP.')) return;
    const body = await readBody(req); const email = text(body.email, 180).toLowerCase();
    if (!enforceRateLimit(res, 'login:acct', `${ip}:${email}`, 10, 15 * 60000, 'Too many failed login attempts for this account.')) return;
    const user = db.prepare('SELECT * FROM users WHERE email=?').get(email);
    if (!user || !checkPassword(String(body.password || ''), user.password_hash)) return fail(res, 401, 'Email or password is incorrect.');
    if (!user.is_active) return fail(res, 403, 'Your account has been suspended by an administrator.');
    const token = createSessionForUser(user.id);
    return sendJson(res, 200, { token, user: publicUser(user) });
  }

  if (path === '/api/auth/otp-request' && method === 'POST') {
    const ip = getClientIp(req);
    if (!enforceRateLimit(res, 'otpReq:ip', ip, 15, 10 * 60000, 'Too many OTP requests from your device.')) return;
    const body = await readBody(req);
    const email = text(body.email, 180).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail(res, 400, 'Enter a valid Gmail or email address.');
    const prevRec = otpStore.get(email);
    if (prevRec && prevRec.sentAt && Date.now() - prevRec.sentAt < 25000) {
      const waitSec = Math.ceil((25000 - (Date.now() - prevRec.sentAt)) / 1000);
      return fail(res, 429, `Please wait ${waitSec}s before requesting another OTP.`);
    }
    if (!enforceRateLimit(res, 'otpReq:email', email, 5, 10 * 60000, 'Too many OTP requests for this email.')) return;
    const existing = db.prepare('SELECT id,name,email,role,is_active FROM users WHERE email=?').get(email);
    if (existing && !existing.is_active) return fail(res, 403, 'Your account is currently suspended.');
    if (existing && existing.role === 'admin') return fail(res, 403, 'Admin accounts must sign in with password on /admin.');

    const code = String(Math.floor(100000 + Math.random() * 900000));
    const displayName = existing?.name || email.split('@')[0].replace(/[._-]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase()).slice(0, 50) || 'Customer';
    otpStore.set(email, { code, expiresAt: Date.now() + 5 * 60000, sentAt: Date.now(), attempts: 0, isNewUser: !existing });

    const smtp = getSmtpConfig();
    if (smtp.configured) {
      try {
        await sendOtpEmail({ to: email, code, recipientName: displayName });
        return sendJson(res, 200, { ok: true, sentVia: smtp.provider, isNewUser: !existing, message: `6-digit OTP sent to ${email}` });
      } catch (err) {
        otpStore.delete(email);
        return fail(res, 502, err.message);
      }
    }
    if (!smtp.allowPreview) {
      otpStore.delete(email);
      return fail(res, 503, 'Gmail OTP delivery is not configured yet. Ask the Admin to configure Gmail App Password in /admin.');
    }
    return sendJson(res, 200, {
      ok: true,
      sentVia: 'preview',
      isNewUser: !existing,
      message: `Gmail SMTP not configured yet — preview OTP ready for ${email}`,
      otpPreview: code,
    });
  }

  if (path === '/api/auth/otp-verify' && method === 'POST') {
    const ip = getClientIp(req);
    if (!enforceRateLimit(res, 'otpVerify:ip', ip, 15, 10 * 60000, 'Too many OTP verification attempts.')) return;
    const body = await readBody(req);
    const email = text(body.email, 180).toLowerCase();
    const otp = text(body.otp, 10);
    const customName = text(body.name, 100);
    const record = otpStore.get(email);
    if (!record || record.expiresAt < Date.now()) {
      otpStore.delete(email);
      return fail(res, 401, 'Invalid or expired OTP. Request a new code.');
    }
    if (record.code !== otp) {
      record.attempts = (record.attempts || 0) + 1;
      if (record.attempts >= 5) {
        otpStore.delete(email);
        return fail(res, 401, 'Too many wrong OTP attempts. Request a new code.');
      }
      return fail(res, 401, `Invalid OTP (${5 - record.attempts} tries left).`);
    }
    otpStore.delete(email);

    let account = db.prepare('SELECT id,name,email,role,phone,avatar,address_json,super_coins,wallet_balance,is_active FROM users WHERE email=?').get(email);
    const createdJustNow = !account;
    if (!account) {
      const derivedName = customName || email.split('@')[0].replace(/[._-]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase()).slice(0, 60) || 'Customer';
      const randomPass = randomBytes(24).toString('hex');
      const result = db.prepare("INSERT INTO users(name,email,password_hash,role,is_active) VALUES(?,?,?,'customer',1)").run(derivedName, email, passwordHash(randomPass));
      account = db.prepare('SELECT id,name,email,role,phone,avatar,address_json,super_coins,wallet_balance,is_active FROM users WHERE id=?').get(result.lastInsertRowid);
      ensureUserReferralCode(account.id);
      processReferralOnNewUser(account.id, account.name, body.referralCode || body.ref || '');
    }
    if (!account || !account.is_active) return fail(res, 403, 'Account not available.');
    const token = createSessionForUser(account.id);
    return sendJson(res, 200, { token, user: publicUser(account), isNewUser: createdJustNow });
  }

  if (path === '/api/auth/register' && method === 'POST') {
    if (!enforceRateLimit(res, 'register:ip', getClientIp(req), 8, 60 * 60000, 'Too many signups from this IP.')) return;
    const body = await readBody(req); const name = text(body.name, 100); const email = text(body.email, 180).toLowerCase();
    const password = String(body.password || '');
    if (!name || !email.includes('@') || password.length < 8) return fail(res, 400, 'Enter your name, a valid email and a password with at least 8 characters.');
    try {
      const result = db.prepare("INSERT INTO users(name,email,password_hash,role,is_active) VALUES(?,?,?,'customer',1)").run(name, email, passwordHash(password));
      const newUid = Number(result.lastInsertRowid);
      ensureUserReferralCode(newUid);
      processReferralOnNewUser(newUid, name, body.referralCode || body.ref || '');
      const token = createSessionForUser(newUid);
      return sendJson(res, 201, { token, user: publicUser(db.prepare('SELECT id,name,email,role,phone,avatar,address_json,super_coins,wallet_balance,is_active FROM users WHERE id=?').get(newUid)) });
    } catch (err) { if (String(err.message).includes('UNIQUE')) return fail(res, 409, 'An account with this email already exists.'); throw err; }
  }
  if (path === '/api/referrals/me' && method === 'GET') {
    const user = getAuth(req);
    if (!user) return fail(res, 401, 'Sign in to view your referrals.');
    const referralCode = ensureUserReferralCode(user.id);
    const rows = db.prepare(`SELECT r.id, r.coupon_code, r.discount_pct, r.max_discount, r.is_used, r.created_at, u.name AS friend_name
      FROM referrals r LEFT JOIN users u ON u.id=r.referee_id WHERE r.referrer_id=? ORDER BY r.id DESC`).all(user.id);
    return sendJson(res, 200, {
      referralCode,
      referrals: rows.map(r => ({ ...r, is_used: Boolean(r.is_used) })),
      availableCoupons: rows.filter(r => !r.is_used).map(r => ({ couponCode: r.coupon_code, discountPct: r.discount_pct, maxDiscount: r.max_discount, friendName: r.friend_name || 'Friend' })),
    });
  }
  if (path === '/api/coupons/validate' && method === 'GET') {
    const user = getAuth(req);
    if (!user) return fail(res, 401, 'Sign in to validate coupons.');
    const code = url.searchParams.get('code') || '';
    const subtotal = Math.max(0, Number(url.searchParams.get('subtotal') || 0));
    try {
      const resC = evaluateCoupon(code, subtotal, user.id);
      return sendJson(res, 200, { valid: true, code: resC.code, discount: resC.discount });
    } catch (err) {
      return fail(res, err.status || 400, err.message);
    }
  }
  if (path === '/api/auth/me' && method === 'GET') {
    const user = getAuth(req); return user ? sendJson(res, 200, { user: publicUser(user) }) : fail(res, 401, 'Please sign in again.');
  }
  if (path === '/api/auth/profile' && (method === 'PATCH' || method === 'PUT')) {
    const user = getAuth(req);
    if (!user) return fail(res, 401, 'Sign in to update your profile.');
    const body = await readBody(req);
    const name = text(body.name ?? user.name, 100);
    const email = text(body.email ?? user.email, 180).toLowerCase();
    const phone = text(body.phone ?? user.phone, 24);
    const rawAvatar = body.avatar === undefined ? user.avatar : String(body.avatar || '').trim();
    const currentAddr = safeParseObj(user.address_json);
    const addrIn = body.address && typeof body.address === 'object' ? body.address : currentAddr;
    const cleanAddr = {
      line1: text(addrIn.line1 ?? currentAddr.line1 ?? '', 180),
      city: text(addrIn.city ?? currentAddr.city ?? '', 80),
      state: text(addrIn.state ?? currentAddr.state ?? '', 80),
      pincode: text(addrIn.pincode ?? currentAddr.pincode ?? '', 12),
    };
    if (name.length < 2) return fail(res, 400, 'Enter your full name (minimum 2 characters).');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail(res, 400, 'Enter a valid Gmail or email address.');
    if (!validAvatarValue(rawAvatar)) return fail(res, 400, 'Profile photo must be an uploaded image (under 400KB) or valid https:// image URL.');
    if (email !== user.email) {
      const taken = db.prepare('SELECT id FROM users WHERE email=? AND id!=?').get(email, user.id);
      if (taken) return fail(res, 409, 'This email / Gmail is already linked to another SHOPNEX account.');
    }
    db.prepare('UPDATE users SET name=?, email=?, phone=?, avatar=?, address_json=? WHERE id=?')
      .run(name, email, phone, rawAvatar, JSON.stringify(cleanAddr), user.id);
    const updated = db.prepare('SELECT id,name,email,role,phone,avatar,address_json,super_coins,wallet_balance,is_active FROM users WHERE id=?').get(user.id);
    return sendJson(res, 200, { ok: true, user: publicUser(updated) });
  }
  if (path === '/api/auth/logout' && method === 'POST') {
    const token = req.headers.authorization?.match(/^Bearer (.+)$/i)?.[1];
    if (token) db.prepare('DELETE FROM sessions WHERE token_hash=?').run(digest(token));
    return sendJson(res, 200, { ok: true });
  }

  const user = getAuth(req);

  if (path === '/api/wallet' && method === 'GET') {
    if (!user) return fail(res, 401, 'Sign in to view your SHOPNEX Wallet.');
    const balRow = db.prepare('SELECT wallet_balance FROM users WHERE id=?').get(user.id);
    const transactions = db.prepare('SELECT id,order_id,type,amount,balance_after,reason,created_by,created_at FROM wallet_transactions WHERE user_id=? ORDER BY id DESC LIMIT 60').all(user.id);
    return sendJson(res, 200, {
      walletBalance: Number(Number(balRow?.wallet_balance ?? 0).toFixed(2)),
      transactions: transactions.map(t => ({ ...t, amount: Number(t.amount), balance_after: Number(t.balance_after) })),
    });
  }

  if (path === '/api/notifications' && method === 'GET') {
    if (!user) return fail(res, 401, 'Sign in to view notifications.');
    const notifications = db.prepare('SELECT id,order_id,type,title,message,link_tab,is_read,created_at FROM notifications WHERE user_id=? ORDER BY id DESC LIMIT 40').all(user.id)
      .map(n => ({ ...n, is_read: Boolean(n.is_read) }));
    const unreadCount = Number(db.prepare('SELECT COUNT(*) AS cnt FROM notifications WHERE user_id=? AND is_read=0').get(user.id)?.cnt ?? 0);
    return sendJson(res, 200, { notifications, unreadCount });
  }
  const notifReadMatch = path.match(/^\/api\/notifications\/(\d+)\/read$/);
  if (notifReadMatch && method === 'PATCH') {
    if (!user) return fail(res, 401, 'Sign in required.');
    db.prepare('UPDATE notifications SET is_read=1 WHERE id=? AND user_id=?').run(Number(notifReadMatch[1]), user.id);
    return sendJson(res, 200, { ok: true });
  }
  if (path === '/api/notifications/read-all' && method === 'POST') {
    if (!user) return fail(res, 401, 'Sign in required.');
    db.prepare('UPDATE notifications SET is_read=1 WHERE user_id=? AND is_read=0').run(user.id);
    return sendJson(res, 200, { ok: true });
  }

  // Customer Support Messaging APIs (Customers <-> Admin & Manager)
  if (path === '/api/support/tickets' && method === 'GET') {
    if (!user) return fail(res, 401, 'Sign in to view support messages.');
    const canSeeAll = ['admin', 'manager'].includes(user.role);
    const rows = canSeeAll
      ? db.prepare(`SELECT t.*, u.name AS customer_name, u.email AS customer_email, u.phone AS customer_phone,
          (SELECT message FROM support_messages m WHERE m.ticket_id=t.id ORDER BY m.id DESC LIMIT 1) AS last_message,
          (SELECT sender_role FROM support_messages m WHERE m.ticket_id=t.id ORDER BY m.id DESC LIMIT 1) AS last_sender_role,
          (SELECT COUNT(*) FROM support_messages m WHERE m.ticket_id=t.id) AS message_count
          FROM support_tickets t JOIN users u ON u.id=t.user_id
          ORDER BY CASE t.status WHEN 'OPEN' THEN 0 WHEN 'IN_PROGRESS' THEN 1 ELSE 2 END, t.updated_at DESC LIMIT 150`).all()
      : db.prepare(`SELECT t.*,
          (SELECT message FROM support_messages m WHERE m.ticket_id=t.id ORDER BY m.id DESC LIMIT 1) AS last_message,
          (SELECT sender_role FROM support_messages m WHERE m.ticket_id=t.id ORDER BY m.id DESC LIMIT 1) AS last_sender_role,
          (SELECT COUNT(*) FROM support_messages m WHERE m.ticket_id=t.id) AS message_count
          FROM support_tickets t WHERE t.user_id=?
          ORDER BY t.updated_at DESC LIMIT 60`).all(user.id);
    return sendJson(res, 200, { tickets: rows });
  }

  if (path === '/api/support/tickets' && method === 'POST') {
    if (!user) return fail(res, 401, 'Sign in to send a support message.');
    if (!enforceRateLimit(res, 'ticket:user', String(user.id), 12, 15 * 60000, 'Too many support tickets created.')) return;
    const body = await readBody(req);
    const subject = text(body.subject, 120);
    const category = text(body.category, 40) || 'General';
    const message = text(body.message, 1000);
    const rawOrderId = body.orderId ? Number(body.orderId) : null;
    if (subject.length < 3 || message.length < 2) {
      return fail(res, 400, 'Enter a subject and your support message.');
    }
    let validOrderId = null;
    if (rawOrderId && Number.isInteger(rawOrderId)) {
      const ord = db.prepare('SELECT id,user_id FROM orders WHERE id=?').get(rawOrderId);
      if (ord && (ord.user_id === user.id || ['admin', 'manager'].includes(user.role))) validOrderId = ord.id;
    }
    const nowIso = new Date().toISOString();
    db.exec('BEGIN IMMEDIATE');
    try {
      const tRes = db.prepare("INSERT INTO support_tickets(user_id,order_id,subject,category,status,created_at,updated_at) VALUES(?,?,?,?,'OPEN',?,?)")
        .run(user.id, validOrderId, subject, category, nowIso, nowIso);
      const ticketId = Number(tRes.lastInsertRowid);
      db.prepare('INSERT INTO support_messages(ticket_id,sender_id,sender_role,sender_name,message,created_at) VALUES(?,?,?,?,?,?)')
        .run(ticketId, user.id, user.role, user.name, message, nowIso);
      db.exec('COMMIT');
      const ticket = db.prepare('SELECT * FROM support_tickets WHERE id=?').get(ticketId);
      notifyRoles(['admin', 'manager'], {
        orderId: validOrderId,
        type: 'SUPPORT',
        title: `🎧 New Support Ticket #${ticketId}`,
        message: `${user.name}: ${subject}`,
        linkTab: 'support',
      });
      return sendJson(res, 201, { ticket });
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  const supportMsgsMatch = path.match(/^\/api\/support\/tickets\/(\d+)\/messages$/);
  if (supportMsgsMatch && method === 'GET') {
    if (!user) return fail(res, 401, 'Sign in to view ticket messages.');
    const id = Number(supportMsgsMatch[1]);
    const ticket = db.prepare(`SELECT t.*, u.name AS customer_name, u.email AS customer_email, u.phone AS customer_phone
      FROM support_tickets t JOIN users u ON u.id=t.user_id WHERE t.id=?`).get(id);
    if (!ticket) return fail(res, 404, 'Support ticket not found.');
    if (ticket.user_id !== user.id && !['admin', 'manager'].includes(user.role)) {
      return fail(res, 403, 'You do not have access to this support ticket.');
    }
    const messages = db.prepare('SELECT * FROM support_messages WHERE ticket_id=? ORDER BY id ASC LIMIT 200').all(id);
    return sendJson(res, 200, { ticket, messages });
  }

  if (supportMsgsMatch && method === 'POST') {
    if (!user) return fail(res, 401, 'Sign in to reply.');
    const id = Number(supportMsgsMatch[1]);
    const ticket = db.prepare('SELECT * FROM support_tickets WHERE id=?').get(id);
    if (!ticket) return fail(res, 404, 'Support ticket not found.');
    if (ticket.user_id !== user.id && !['admin', 'manager'].includes(user.role)) {
      return fail(res, 403, 'You do not have access to reply on this ticket.');
    }
    const body = await readBody(req);
    const message = text(body.message, 1000);
    if (!message) return fail(res, 400, 'Enter a reply message.');
    const nowIso = new Date().toISOString();
    const isStaff = ['admin', 'manager'].includes(user.role);
    const nextStatus = isStaff
      ? (ticket.status === 'OPEN' ? 'IN_PROGRESS' : ticket.status)
      : (ticket.status === 'RESOLVED' ? 'OPEN' : ticket.status);
    db.exec('BEGIN IMMEDIATE');
    try {
      const mRes = db.prepare('INSERT INTO support_messages(ticket_id,sender_id,sender_role,sender_name,message,created_at) VALUES(?,?,?,?,?,?)')
        .run(id, user.id, user.role, user.name, message, nowIso);
      db.prepare('UPDATE support_tickets SET status=?, updated_at=? WHERE id=?').run(nextStatus, nowIso, id);
      db.exec('COMMIT');
      const created = db.prepare('SELECT * FROM support_messages WHERE id=?').get(mRes.lastInsertRowid);
      if (isStaff && ticket.user_id !== user.id) {
        notifyUsers([ticket.user_id], {
          orderId: ticket.order_id,
          type: 'SUPPORT',
          title: `💬 Reply on Support #${id}`,
          message: `${user.name}: ${message.slice(0, 120)}`,
          linkTab: 'support',
        });
      } else if (!isStaff) {
        notifyRoles(['admin', 'manager'], {
          orderId: ticket.order_id,
          type: 'SUPPORT',
          title: `💬 Customer Reply on #${id}`,
          message: `${user.name}: ${message.slice(0, 120)}`,
          linkTab: 'support',
        });
      }
      return sendJson(res, 201, { message: created, status: nextStatus });
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  const supportStatusMatch = path.match(/^\/api\/support\/tickets\/(\d+)\/status$/);
  if (supportStatusMatch && method === 'PATCH') {
    if (!user) return fail(res, 401, 'Sign in required.');
    const id = Number(supportStatusMatch[1]);
    const ticket = db.prepare('SELECT * FROM support_tickets WHERE id=?').get(id);
    if (!ticket) return fail(res, 404, 'Support ticket not found.');
    if (ticket.user_id !== user.id && !['admin', 'manager'].includes(user.role)) {
      return fail(res, 403, 'Only Customer, Manager or Admin can update ticket status.');
    }
    const body = await readBody(req);
    const status = text(body.status, 30).toUpperCase();
    if (!['OPEN', 'IN_PROGRESS', 'RESOLVED'].includes(status)) return fail(res, 400, 'Invalid ticket status.');
    if (ticket.user_id === user.id && !['admin', 'manager'].includes(user.role) && status === 'IN_PROGRESS') {
      return fail(res, 403, 'Only Admin or Manager can mark In Progress.');
    }
    db.prepare('UPDATE support_tickets SET status=?, updated_at=? WHERE id=?').run(status, new Date().toISOString(), id);
    return sendJson(res, 200, { ok: true, status });
  }

  // Full Admin Command Center APIs (Strictly role === 'admin')
  if (path.startsWith('/api/admin/')) {
    if (!user || user.role !== 'admin') return fail(res, user ? 403 : 401, 'Administrator access is required.');

    if (path === '/api/admin/email-settings' && method === 'GET') {
      const cfg = getSmtpConfig();
      return sendJson(res, 200, {
        provider: cfg.provider,
        smtpUser: cfg.user,
        hasPassword: Boolean(cfg.pass),
        hasApiKey: Boolean(cfg.apiKey),
        fromName: cfg.fromName,
        allowPreview: cfg.allowPreview,
        configured: cfg.configured,
      });
    }
    if (path === '/api/admin/email-settings' && method === 'PUT') {
      const body = await readBody(req);
      const provider = ['gmail', 'apps_script', 'brevo', 'resend'].includes(String(body.provider || 'gmail').toLowerCase())
        ? String(body.provider).toLowerCase() : 'gmail';
      const smtpUser = text(body.smtpUser, 180).toLowerCase();
      const smtpPass = typeof body.smtpPass === 'string' ? body.smtpPass.replace(/\s+/g, '').slice(0, 120) : '';
      const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim().slice(0, 400) : '';
      const fromName = text(body.fromName, 80) || 'SHOPNEX';
      const allowPreview = body.allowPreview === false ? '0' : '1';
      const effectiveApiKey = apiKey || getSetting('email_api_key', '');
      if (provider === 'brevo') {
        if (!smtpUser || !smtpUser.includes('@')) return fail(res, 400, 'Enter your verified Brevo Sender Email Address.');
        if (effectiveApiKey.startsWith('xsmtpsib-')) return fail(res, 400, 'Wrong key type: you pasted a Brevo SMTP key (xsmtpsib-...). Open Brevo -> API Keys tab and copy an API key starting with xkeysib-...');
        if (!effectiveApiKey.startsWith('xkeysib-')) return fail(res, 400, 'Enter a valid Brevo API key starting with xkeysib-... (from Brevo -> SMTP & API -> API Keys tab).');
      } else if (provider === 'resend') {
        if (!smtpUser || !smtpUser.includes('@')) return fail(res, 400, 'Enter your Resend Sender Email Address.');
        if (!effectiveApiKey.startsWith('re_')) return fail(res, 400, 'Enter a valid Resend API key starting with re_...');
      } else if (provider === 'apps_script') {
        if (!/^https?:\/\//i.test(effectiveApiKey)) return fail(res, 400, 'Paste your Google Apps Script Web App URL starting with https://script.google.com/...');
      }
      setSetting('email_provider', provider);
      setSetting('smtp_user', smtpUser);
      if (smtpPass) setSetting('smtp_pass', encryptSecret(smtpPass));
      if (apiKey) setSetting('email_api_key', encryptSecret(apiKey));
      setSetting('smtp_from_name', fromName);
      setSetting('allow_otp_preview', allowPreview);
      setSetting('allow_otp_preview_explicit', '1');
      const cfg = getSmtpConfig();
      return sendJson(res, 200, { ok: true, configured: cfg.configured });
    }
    if (path === '/api/admin/fleet-map' && method === 'GET') {
      const validCoord = (la, ln) => la !== null && la !== undefined && ln !== null && ln !== undefined
        && Number.isFinite(Number(la)) && Number.isFinite(Number(ln)) && !(Number(la) === 0 && Number(ln) === 0);
      const hubs = db.prepare('SELECT id,name,city,pincode,address,lat,lng FROM hubs WHERE is_active=1 ORDER BY id DESC').all();
      const itemStmt = db.prepare('SELECT product_id,title,quantity,price FROM order_items WHERE order_id=?');
      const activeOrders = db.prepare(`SELECT o.id,o.status,o.total,o.payment_method,o.address_json,o.hub_id,o.hub_name,o.hub_lat,o.hub_lng,o.dp_lat,o.dp_lng,o.dp_location_label,o.dp_eta_mins,o.dp_updated_at,o.dest_lat,o.dest_lng,o.cust_gps_shared,o.cust_loc_label,o.delivery_partner_id,u.name AS customer_name,u.phone AS customer_phone,dp.name AS delivery_partner_name,dp.phone AS delivery_partner_phone,dp.last_lat AS rider_last_lat,dp.last_lng AS rider_last_lng
        FROM orders o JOIN users u ON u.id=o.user_id
        LEFT JOIN users dp ON dp.id=o.delivery_partner_id
        WHERE o.status NOT IN ('DELIVERED','CANCELLED') ORDER BY o.id DESC LIMIT 120`).all().map(o => {
          let addr = {};
          try { addr = JSON.parse(o.address_json || '{}'); } catch {}
          const rLat = validCoord(o.rider_last_lat, o.rider_last_lng) ? Number(o.rider_last_lat) : (validCoord(o.dp_lat, o.dp_lng) ? Number(o.dp_lat) : null);
          const rLng = validCoord(o.rider_last_lat, o.rider_last_lng) ? Number(o.rider_last_lng) : (validCoord(o.dp_lat, o.dp_lng) ? Number(o.dp_lng) : null);
          return {
            ...o,
            address: addr,
            dp_lat: rLat,
            dp_lng: rLng,
            items: itemStmt.all(o.id),
          };
        });
      const riderRows = db.prepare("SELECT id,name,phone,last_lat,last_lng,last_loc_label,last_loc_at FROM users WHERE role='delivery' AND is_active=1 ORDER BY name").all();
      const riders = riderRows.map(r => {
        const myActive = activeOrders.filter(o => o.delivery_partner_id === r.id);
        const latestOrd = myActive[0];
        const hasUserGps = validCoord(r.last_lat, r.last_lng);
        const hasOrdGps = latestOrd && validCoord(latestOrd.dp_lat, latestOrd.dp_lng);
        const lat = hasUserGps ? Number(r.last_lat) : (hasOrdGps ? Number(latestOrd.dp_lat) : null);
        const lng = hasUserGps ? Number(r.last_lng) : (hasOrdGps ? Number(latestOrd.dp_lng) : null);
        const label = r.last_loc_label || latestOrd?.dp_location_label || (myActive.length ? 'Active on delivery' : 'Waiting for GPS ping');
        const updatedAt = r.last_loc_at || latestOrd?.dp_updated_at || '';
        return {
          id: r.id,
          name: r.name,
          phone: r.phone || '',
          lat,
          lng,
          label,
          updatedAt,
          activeOrderIds: myActive.map(o => o.id),
        };
      });
      return sendJson(res, 200, { hubs, riders, activeOrders });
    }

    if (path === '/api/admin/hubs' && method === 'POST') {
      const body = await readBody(req);
      const name = text(body.name, 90);
      const city = text(body.city, 60);
      const pincode = text(body.pincode, 12);
      const address = text(body.address, 200);
      const lat = Number(body.lat);
      const lng = Number(body.lng);
      if (!name || !Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
        return fail(res, 400, 'Enter Hub Name and valid Latitude / Longitude.');
      }
      const r = db.prepare('INSERT INTO hubs(name,city,pincode,address,lat,lng,is_active) VALUES(?,?,?,?,?,?,1)')
        .run(name, city, pincode, address, Number(lat.toFixed(6)), Number(lng.toFixed(6)));
      const created = db.prepare('SELECT * FROM hubs WHERE id=?').get(r.lastInsertRowid);
      notifyRoles(['delivery'], {
        type: 'HUB',
        title: `🏢 New Pickup Hub Added: ${name}`,
        message: `${[address, city, pincode].filter(Boolean).join(', ') || 'New hub ready for parcel pickups.'}`,
        linkTab: 'hubs',
      });
      return sendJson(res, 201, { hub: created });
    }

    const adminHubDel = path.match(/^\/api\/admin\/hubs\/(\d+)$/);
    if (adminHubDel && method === 'DELETE') {
      const id = Number(adminHubDel[1]);
      const upd = db.prepare('UPDATE hubs SET is_active=0 WHERE id=?').run(id);
      return upd.changes ? sendJson(res, 200, { ok: true }) : fail(res, 404, 'Hub not found.');
    }

    const adminOrderHub = path.match(/^\/api\/admin\/orders\/(\d+)\/hub$/);
    if (adminOrderHub && method === 'PATCH') {
      const orderId = Number(adminOrderHub[1]);
      const body = await readBody(req);
      const hubId = Number(body.hubId);
      const hub = db.prepare('SELECT * FROM hubs WHERE id=? AND is_active=1').get(hubId);
      if (!hub) return fail(res, 404, 'Selected Hub not found.');
      const ord = db.prepare('SELECT id,status,delivery_partner_id FROM orders WHERE id=?').get(orderId);
      if (!ord) return fail(res, 404, 'Order not found.');
      const hubAddr = [hub.address, hub.city, hub.pincode].filter(Boolean).join(', ');
      db.prepare('UPDATE orders SET hub_id=?, hub_name=?, hub_lat=?, hub_lng=?, hub_address=? WHERE id=?')
        .run(hub.id, hub.name, hub.lat, hub.lng, hubAddr, orderId);
      if (['CONFIRMED', 'PACKED'].includes(ord.status)) {
        db.prepare('UPDATE orders SET dp_lat=?, dp_lng=?, dp_location_label=? WHERE id=?')
          .run(hub.lat, hub.lng, `Parcel at ${hub.name}`, orderId);
      }
      if (ord.delivery_partner_id) {
        notifyUsers([ord.delivery_partner_id], {
          orderId,
          type: 'HUB',
          title: `🏢 Pickup Hub Updated for Order #${orderId}`,
          message: `Pick up parcel from ${hub.name} (${hubAddr}).`,
          linkTab: 'orders',
        });
      }
      return sendJson(res, 200, { ok: true, hub });
    }

    if (path === '/api/admin/festival' && method === 'GET') {
      return sendJson(res, 200, { active: getFestivalConfig(), presets: Object.values(FESTIVAL_PRESETS) });
    }
    if (path === '/api/admin/festival' && method === 'PUT') {
      const body = await readBody(req);
      const pid = text(body.festivalId, 40).toLowerCase();
      const preset = FESTIVAL_PRESETS[pid] || getFestivalConfig();
      const isPresetSwitch = Boolean(FESTIVAL_PRESETS[pid]) && body.title === undefined && body.couponCode === undefined;
      const next = isPresetSwitch
        ? { ...preset }
        : {
            ...preset,
            festivalId: preset.festivalId,
            title: body.title !== undefined ? text(body.title, 120) || preset.title : preset.title,
            subtitle: body.subtitle !== undefined ? text(body.subtitle, 220) || preset.subtitle : preset.subtitle,
            badge: body.badge !== undefined ? text(body.badge, 80) || preset.badge : preset.badge,
            couponCode: body.couponCode !== undefined ? text(body.couponCode, 24).toUpperCase() : preset.couponCode,
            discountPct: body.discountPct !== undefined ? Math.max(0, Math.min(75, Math.round(Number(body.discountPct) || 0))) : preset.discountPct,
            maxDiscount: body.maxDiscount !== undefined ? Math.max(0, Math.min(25000, Math.round(Number(body.maxDiscount) || 0))) : preset.maxDiscount,
            autoApply: body.autoApply !== undefined ? Boolean(body.autoApply) : preset.autoApply,
          };
      setSetting('festival_config', JSON.stringify(next));
      return sendJson(res, 200, { ok: true, active: next });
    }
    if (path === '/api/admin/payment-settings' && method === 'GET') {
      return sendJson(res, 200, { ...getPaymentConfig(), instantHub: getInstantHubConfig() });
    }
    if (path === '/api/admin/payment-settings' && method === 'PUT') {
      const body = await readBody(req);
      const curCfg = getPaymentConfig();
      const upiId = body.upiId !== undefined ? text(body.upiId, 120) : curCfg.upiId;
      const merchantName = body.merchantName !== undefined ? (text(body.merchantName, 100) || 'SHOPNEX Commerce') : curCfg.merchantName;
      const gstin = body.gstin !== undefined ? (text(body.gstin, 30).toUpperCase() || '23AABCS1429B1Z5') : curCfg.gstin;
      const rawFee = body.shippingFee;
      const shippingFee = rawFee === undefined || rawFee === '' ? curCfg.shippingFee
        : (Number.isFinite(Number(rawFee)) ? Math.max(0, Math.round(Number(rawFee))) : 0);
      const rawMin = body.freeShippingMin;
      const freeShippingMin = rawMin === undefined || rawMin === '' ? curCfg.freeShippingMin
        : (Number.isFinite(Number(rawMin)) ? Math.max(0, Math.round(Number(rawMin))) : 499);
      if (body.upiId !== undefined && (!upiId || !upiId.includes('@'))) return fail(res, 400, 'Enter a valid Merchant UPI ID (e.g. yourname@okicici or mobile@ybl).');
      setSetting('merchant_upi_id', upiId);
      setSetting('merchant_upi_name', merchantName);
      setSetting('merchant_gstin', gstin);
      setSetting('shipping_fee', shippingFee);
      setSetting('free_shipping_min', freeShippingMin);
      if (body.instantHub && typeof body.instantHub === 'object') {
        const curHub = getInstantHubConfig();
        const hLabel = text(body.instantHub.hubLabel, 80) || curHub.hubLabel;
        const hPin = text(body.instantHub.hubPincode, 12) || curHub.hubPincode;
        const hLat = Number(body.instantHub.hubLat);
        const hLng = Number(body.instantHub.hubLng);
        const hMax = Number(body.instantHub.maxKm);
        setSetting('instant_hub_label', hLabel);
        setSetting('instant_hub_pincode', hPin);
        if (Number.isFinite(hLat) && hLat >= -90 && hLat <= 90) setSetting('instant_hub_lat', String(hLat));
        if (Number.isFinite(hLng) && hLng >= -180 && hLng <= 180) setSetting('instant_hub_lng', String(hLng));
        if (Number.isFinite(hMax)) setSetting('instant_max_km', String(Math.min(2, Math.max(0.5, hMax))));
      }
      return sendJson(res, 200, { ok: true, upiId, merchantName, gstin, shippingFee, freeShippingMin, instantHub: getInstantHubConfig() });
    }
    if (path === '/api/admin/email-test' && method === 'POST') {
      const body = await readBody(req);
      const to = text(body.to, 180).toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return fail(res, 400, 'Enter a valid recipient email address.');
      const testCode = String(Math.floor(100000 + Math.random() * 900000));
      try {
        const info = await sendOtpEmail({ to, code: testCode, recipientName: user.name });
        const cfg = getSmtpConfig();
        const outdatedAppsScript = cfg.provider === 'apps_script' && Number(info?.scriptVer || 1) < 2;
        return sendJson(res, 200, {
          ok: true,
          outdatedAppsScript,
          message: outdatedAppsScript
            ? `⚠️ Mail sent to ${to}, par Google Apps Script par PURANA code chal raha hai (isliye gmail name aa raha hai)! Updated code paste karke Deploy → New version karein.`
            : `Test OTP email sent to ${to} with sender "${cfg.fromName}"! Check Inbox.`,
        });
      } catch (err) {
        return fail(res, 502, err.message);
      }
    }

    if (path === '/api/admin/cloud-sync' && method === 'POST') {
      if (!cloudSyncEnabled()) return fail(res, 400, 'Set CLOUD_SYNC_GITHUB_REPO and CLOUD_SYNC_GITHUB_TOKEN environment variables first.');
      const out = await pushDbToCloudNow();
      return out.ok ? sendJson(res, 200, { ok: true, cloudSync: getCloudSyncStatus(), result: out }) : fail(res, 502, out.error || 'Cloud backup failed.');
    }

    if (path === '/api/admin/overview' && method === 'GET') {
      const revenueRow = db.prepare("SELECT COUNT(*) AS count, COALESCE(SUM(total),0) AS sales FROM orders WHERE status!='CANCELLED'").get();
      const statusRows = db.prepare('SELECT status, COUNT(*) AS count FROM orders GROUP BY status').all();
      const productStats = db.prepare("SELECT COUNT(*) AS total, SUM(CASE WHEN is_active=1 THEN 1 ELSE 0 END) AS active, SUM(CASE WHEN stock < 10 AND is_active=1 THEN 1 ELSE 0 END) AS low_stock, SUM(CASE WHEN COALESCE(approval_status,'APPROVED')='PENDING' THEN 1 ELSE 0 END) AS pending_approval FROM products").get();
      const userStats = db.prepare('SELECT role, COUNT(*) AS count FROM users GROUP BY role').all();
      const catStats = db.prepare('SELECT category, COUNT(*) AS products, COALESCE(SUM(stock),0) AS stock FROM products WHERE is_active=1 GROUP BY category ORDER BY products DESC').all();
      const lowStockList = db.prepare('SELECT id,title,category,price,stock,image FROM products WHERE stock < 15 AND is_active=1 ORDER BY stock ASC LIMIT 8').all();
      const recentOrders = db.prepare('SELECT o.id,o.status,o.total,o.payment_method,o.created_at,u.name AS customer_name FROM orders o JOIN users u ON u.id=o.user_id ORDER BY o.created_at DESC LIMIT 6').all();
      const openTickets = db.prepare("SELECT COUNT(*) AS count FROM support_tickets WHERE status!='RESOLVED'").get().count;
      return sendJson(res, 200, {
        revenue: Number(revenueRow.sales),
        totalOrders: Number(revenueRow.count),
        ordersByStatus: Object.fromEntries(statusRows.map(r => [r.status, Number(r.count)])),
        products: {
          total: Number(productStats.total || 0),
          active: Number(productStats.active || 0),
          lowStock: Number(productStats.low_stock || 0),
          pendingApproval: Number(productStats.pending_approval || 0),
        },
        usersByRole: Object.fromEntries(userStats.map(r => [r.role, Number(r.count)])),
        categories: catStats,
        lowStockList,
        recentOrders,
        openTickets: Number(openTickets),
        cloudSync: getCloudSyncStatus(),
      });
    }

    if (path === '/api/admin/products' && method === 'GET') {
      const rows = db.prepare(`SELECT p.*, u.name AS seller_name, u.email AS seller_email
        FROM products p LEFT JOIN users u ON u.id=p.seller_id
        ORDER BY CASE WHEN COALESCE(p.approval_status,'APPROVED')='PENDING' THEN 0 ELSE 1 END, p.created_at DESC, p.id DESC`).all();
      const sellers = db.prepare("SELECT id,name,email,is_active FROM users WHERE role='seller' ORDER BY name").all();
      const products = rows.map(productRow);
      const pendingCount = products.filter(p => p.approval_status === 'PENDING').length;
      return sendJson(res, 200, { products, sellers, pendingCount });
    }

    const adminProdApproval = path.match(/^\/api\/admin\/products\/(\d+)\/approval$/);
    if (adminProdApproval && method === 'PATCH') {
      const id = Number(adminProdApproval[1]);
      const prod = db.prepare('SELECT id,title,seller_id FROM products WHERE id=?').get(id);
      if (!prod) return fail(res, 404, 'Product not found.');
      const body = await readBody(req);
      const nextStatus = String(body.status || '').toUpperCase();
      if (!['APPROVED', 'REJECTED', 'PENDING'].includes(nextStatus)) {
        return fail(res, 400, 'Choose APPROVED, REJECTED, or PENDING.');
      }
      const note = nextStatus === 'APPROVED' ? '' : text(body.note, 300);
      const nextActive = nextStatus === 'APPROVED' ? 1 : 0;
      db.prepare('UPDATE products SET approval_status=?, is_active=?, review_note=? WHERE id=?')
        .run(nextStatus, nextActive, note, id);
      if (prod.seller_id) {
        notifyUsers([prod.seller_id], {
          type: 'PRODUCT',
          title: nextStatus === 'APPROVED' ? `✓ Product Approved: ${prod.title}` : `⚠️ Product Needs Review: ${prod.title}`,
          message: nextStatus === 'APPROVED' ? 'Your product is now live on SHOPNEX!' : (note || 'Please update details and resubmit.'),
          linkTab: 'products',
        });
      }
      return sendJson(res, 200, { ok: true, approvalStatus: nextStatus, isActive: Boolean(nextActive) });
    }

    const adminProdStock = path.match(/^\/api\/admin\/products\/(\d+)\/stock$/);
    if (adminProdStock && method === 'PATCH') {
      const id = Number(adminProdStock[1]);
      const body = await readBody(req);
      const stock = Math.floor(Number(body.stock));
      if (!Number.isInteger(stock) || stock < 0) return fail(res, 400, 'Stock must be 0 or higher.');
      const before = db.prepare('SELECT title,stock FROM products WHERE id=?').get(id);
      const resUpdate = db.prepare('UPDATE products SET stock=? WHERE id=?').run(stock, id);
      if (resUpdate.changes && before && Number(before.stock) <= 0 && stock > 0) {
        const watchers = db.prepare('SELECT user_id FROM wishlists WHERE product_id=?').all(id).map(w => w.user_id);
        if (watchers.length) notifyUsers(watchers, { type: 'WISHLIST', title: `📦 Back in Stock: ${before.title}`, message: 'Your wishlisted product is back in stock — order before it sells out!', linkTab: 'overview' });
      }
      return resUpdate.changes ? sendJson(res, 200, { ok: true }) : fail(res, 404, 'Product not found.');
    }

    const adminProdDelete = path.match(/^\/api\/admin\/products\/(\d+)$/);
    if (adminProdDelete && method === 'DELETE') {
      const id = Number(adminProdDelete[1]);
      const hasOrders = db.prepare('SELECT 1 FROM order_items WHERE product_id=? LIMIT 1').get(id);
      if (hasOrders) {
        db.prepare('UPDATE products SET is_active=0 WHERE id=?').run(id);
        return sendJson(res, 200, { ok: true, archived: true, message: 'Product has past orders, so it was archived (hidden) to preserve order history.' });
      }
      const del = db.prepare('DELETE FROM products WHERE id=?').run(id);
      return del.changes ? sendJson(res, 200, { ok: true, archived: false }) : fail(res, 404, 'Product not found.');
    }

    if (path === '/api/admin/users' && method === 'GET') {
      const users = db.prepare('SELECT id,name,email,role,phone,wallet_balance,allowed_category,is_active,created_at FROM users ORDER BY created_at DESC LIMIT 500').all();
      return sendJson(res, 200, { users: users.map(u => ({ ...u, wallet_balance: Number(u.wallet_balance || 0), allowed_category: u.allowed_category || '', is_active: Boolean(u.is_active) })) });
    }

    const adminUserWallet = path.match(/^\/api\/admin\/users\/(\d+)\/wallet$/);
    if (adminUserWallet && method === 'POST') {
      const targetId = Number(adminUserWallet[1]);
      const target = db.prepare('SELECT id,name,email,wallet_balance FROM users WHERE id=?').get(targetId);
      if (!target) return fail(res, 404, 'User not found.');
      const body = await readBody(req);
      const amount = Number(Number(body.amount).toFixed(2));
      const type = String(body.type || 'CREDIT').toUpperCase() === 'DEBIT' ? 'DEBIT' : 'CREDIT';
      const reason = text(body.reason, 200) || (type === 'CREDIT' ? `Wallet credit by Admin (${user.name})` : `Wallet adjustment by Admin (${user.name})`);
      if (!Number.isFinite(amount) || amount <= 0 || amount > 500000) return fail(res, 400, 'Enter a valid amount between ₹1 and ₹5,00,000.');
      db.exec('BEGIN IMMEDIATE');
      try {
        const nextBalance = creditOrDebitUserWallet({ userId: targetId, orderId: null, type, amount, reason, createdBy: `Admin (${user.name})` });
        db.exec('COMMIT');
        return sendJson(res, 200, { ok: true, walletBalance: nextBalance });
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch {}
        return fail(res, err.status || 400, err.message);
      }
    }

    const adminOrderRefund = path.match(/^\/api\/admin\/orders\/(\d+)\/refund-wallet$/);
    if (adminOrderRefund && method === 'POST') {
      const orderId = Number(adminOrderRefund[1]);
      const order = db.prepare('SELECT id,user_id,status,total,refund_amount,return_status,return_type FROM orders WHERE id=?').get(orderId);
      if (!order) return fail(res, 404, 'Order not found.');
      if (order.status === 'CANCELLED') return fail(res, 409, 'Cancelled orders cannot receive a return wallet refund.');
      if (Number(order.refund_amount || 0) > 0) return fail(res, 409, `₹${order.refund_amount} has already been refunded to Customer Wallet for Order #${orderId}.`);
      const body = await readBody(req);
      const maxRefund = Number(Number(order.total).toFixed(2));
      const reqAmount = body.amount !== undefined && body.amount !== '' ? Number(Number(body.amount).toFixed(2)) : maxRefund;
      if (!Number.isFinite(reqAmount) || reqAmount <= 0 || reqAmount > maxRefund) {
        return fail(res, 400, `Refund amount must be between ₹1 and ₹${maxRefund}.`);
      }
      const note = text(body.note, 200) || `Return Refund for Order #${orderId} transferred on behalf of Admin (${user.name})`;
      const nowIso = new Date().toISOString();
      let newBalance = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        newBalance = creditOrDebitUserWallet({
          userId: order.user_id,
          orderId,
          type: 'CREDIT',
          amount: reqAmount,
          reason: note,
          createdBy: `Admin (${user.name})`,
        });
        const nextReturnStatus = order.return_status ? 'COMPLETED' : 'RETURN_REFUNDED';
        if (order.return_status && order.return_status !== 'COMPLETED' && order.return_type !== 'REPLACEMENT') {
          const lines = db.prepare('SELECT product_id,quantity FROM order_items WHERE order_id=?').all(orderId);
          const restoreStock = db.prepare('UPDATE products SET stock=stock+? WHERE id=?');
          for (const line of lines) restoreStock.run(line.quantity, line.product_id);
        }
        db.prepare('UPDATE orders SET refund_amount=?, refunded_at=?, refunded_by=?, return_status=CASE WHEN return_status!=\'\' THEN \'COMPLETED\' ELSE return_status END WHERE id=?')
          .run(reqAmount, nowIso, user.name, orderId);
        recordTrackingEvent({
          orderId,
          status: nextReturnStatus,
          label: `💸 ₹${reqAmount} Transferred to Customer SHOPNEX Wallet by Admin`,
          note,
          updatedBy: user.name,
        });
        notifyUsers([order.user_id], {
          orderId,
          type: 'WALLET',
          title: `💸 ₹${reqAmount} Refund Credited to Wallet!`,
          message: `Order #${orderId} return refund transferred on behalf of Admin (${user.name}).`,
          linkTab: 'wallet',
        });
        db.exec('COMMIT');
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch {}
        return fail(res, err.status || 500, err.message);
      }

      let emailSent = false;
      const smtp = getSmtpConfig();
      if (smtp.configured) {
        try {
          const cust = db.prepare('SELECT name,email FROM users WHERE id=?').get(order.user_id);
          const items = db.prepare('SELECT title,quantity FROM order_items WHERE order_id=?').all(orderId);
          const itemSummary = items.map(i => `${i.title} x${i.quantity}`).join(', ');
          if (cust?.email) {
            await sendOtpEmail({
              to: cust.email,
              recipientName: cust.name || 'Customer',
              purpose: 'wallet_refund',
              orderId,
              itemSummary,
              refundAmount: reqAmount,
              walletBalance: newBalance,
            });
            emailSent = true;
          }
        } catch (err) {
          console.error('Wallet refund mail warning:', err.message);
        }
      }
      return sendJson(res, 200, { ok: true, orderId, refundAmount: reqAmount, walletBalance: newBalance, refundedBy: user.name, refundedAt: nowIso, emailSent });
    }

    if (path === '/api/admin/users' && method === 'POST') {
      const body = await readBody(req);
      const name = text(body.name, 100);
      const email = text(body.email, 180).toLowerCase();
      const phone = text(body.phone, 30);
      const role = text(body.role, 30).toLowerCase();
      const allowedCategory = role === 'seller' ? text(body.allowedCategory, 60) : '';
      const password = String(body.password || '');
      if (!name || !email.includes('@') || password.length < 8) {
        return fail(res, 400, 'Enter name, valid email, and password (at least 8 characters).');
      }
      if (!['customer', 'seller', 'manager', 'admin', 'delivery'].includes(role)) {
        return fail(res, 400, 'Invalid role selected.');
      }
      try {
        const result = db.prepare('INSERT INTO users(name,email,password_hash,role,phone,allowed_category,is_active) VALUES(?,?,?,?,?,?,1)')
          .run(name, email, passwordHash(password), role, phone, allowedCategory);
        const created = db.prepare('SELECT id,name,email,role,phone,allowed_category,is_active,created_at FROM users WHERE id=?').get(result.lastInsertRowid);
        return sendJson(res, 201, { user: { ...created, allowed_category: created.allowed_category || '', is_active: Boolean(created.is_active) } });
      } catch (err) {
        if (String(err.message).includes('UNIQUE')) return fail(res, 409, 'An account with this email already exists.');
        throw err;
      }
    }

    const adminSellerScope = path.match(/^\/api\/admin\/users\/(\d+)\/seller-scope$/);
    if (adminSellerScope && method === 'PATCH') {
      const id = Number(adminSellerScope[1]);
      const body = await readBody(req);
      const allowedCategory = text(body.allowedCategory, 60);
      const target = db.prepare('SELECT id,role FROM users WHERE id=?').get(id);
      if (!target) return fail(res, 404, 'User not found.');
      if (target.role !== 'seller') return fail(res, 400, 'Category restriction can only be set on Seller accounts.');
      db.prepare('UPDATE users SET allowed_category=? WHERE id=?').run(allowedCategory, id);
      return sendJson(res, 200, { ok: true, allowedCategory });
    }

    const adminUserPwd = path.match(/^\/api\/admin\/users\/(\d+)\/password$/);
    if (adminUserPwd && method === 'PATCH') {
      const id = Number(adminUserPwd[1]);
      const body = await readBody(req);
      const password = String(body.password || '');
      if (password.length < 8) return fail(res, 400, 'New password must be at least 8 characters.');
      const resUpdate = db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(passwordHash(password), id);
      if (!resUpdate.changes) return fail(res, 404, 'User not found.');
      db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
      return sendJson(res, 200, { ok: true });
    }

    const adminUserStatus = path.match(/^\/api\/admin\/users\/(\d+)\/status$/);
    if (adminUserStatus && method === 'PATCH') {
      const id = Number(adminUserStatus[1]);
      if (id === user.id) return fail(res, 400, 'You cannot suspend your own Admin account.');
      const body = await readBody(req);
      const active = body.active === true ? 1 : body.active === false ? 0 : null;
      if (active === null) return fail(res, 400, 'Provide active: true or false.');
      const resUpdate = db.prepare('UPDATE users SET is_active=? WHERE id=?').run(active, id);
      if (!resUpdate.changes) return fail(res, 404, 'User not found.');
      if (!active) db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
      return sendJson(res, 200, { ok: true });
    }

    const adminUserDel = path.match(/^\/api\/admin\/users\/(\d+)$/);
    if (adminUserDel && method === 'DELETE') {
      const id = Number(adminUserDel[1]);
      if (id === user.id) return fail(res, 400, 'You cannot delete your own Admin account.');
      const hasOrders = db.prepare('SELECT 1 FROM orders WHERE user_id=? LIMIT 1').get(id);
      if (hasOrders) return fail(res, 409, 'This user has order records. Suspend their account instead of deleting.');
      db.prepare('UPDATE products SET seller_id=NULL WHERE seller_id=?').run(id);
      db.prepare('UPDATE orders SET delivery_partner_id=NULL WHERE delivery_partner_id=?').run(id);
      db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
      const del = db.prepare('DELETE FROM users WHERE id=?').run(id);
      return del.changes ? sendJson(res, 200, { ok: true }) : fail(res, 404, 'User not found.');
    }

    if (path === '/api/admin/reviews' && method === 'GET') {
      const rows = db.prepare(`SELECT r.*, p.title AS product_title FROM reviews r JOIN products p ON p.id=r.product_id ORDER BY r.created_at DESC LIMIT 100`).all();
      return sendJson(res, 200, { reviews: rows });
    }

    const adminReviewDel = path.match(/^\/api\/admin\/reviews\/(\d+)$/);
    if (adminReviewDel && method === 'DELETE') {
      const id = Number(adminReviewDel[1]);
      const rev = db.prepare('SELECT product_id FROM reviews WHERE id=?').get(id);
      if (!rev) return fail(res, 404, 'Review not found.');
      db.prepare('DELETE FROM reviews WHERE id=?').run(id);
      const agg = db.prepare('SELECT COUNT(*) AS cnt, COALESCE(AVG(rating), 4.5) AS avg FROM reviews WHERE product_id=?').get(rev.product_id);
      if (agg.cnt > 0) db.prepare('UPDATE products SET rating=?, reviews=? WHERE id=?').run(Number(Number(agg.avg).toFixed(1)), agg.cnt, rev.product_id);
      return sendJson(res, 200, { ok: true });
    }
  }

  if (path === '/api/orders' && method === 'POST') {
    if (!user) return fail(res, 401, 'Sign in before placing an order.');
    if (!enforceRateLimit(res, 'order:user', String(user.id), 20, 10 * 60000, 'Too many order attempts.')) return;
    const body = await readBody(req);
    const address = body.address || {};
    const cleanAddress = { name: text(address.name, 100), phone: text(address.phone, 30), line1: text(address.line1, 180), city: text(address.city, 80), state: text(address.state, 80), pincode: text(address.pincode, 12) };
    if (Object.values(cleanAddress).some(v => !v)) return fail(res, 400, 'Complete every delivery address field.');
    const requestedMethod = ['UPI', 'CARD', 'NETBANKING', 'COD', 'WALLET'].includes(String(body.paymentMethod || 'COD').toUpperCase())
      ? String(body.paymentMethod || 'COD').toUpperCase() : 'COD';
    const paymentRef = text(body.paymentRef, 80);
    const wantCoins = body.redeemCoins === true || Number(body.redeemCoins) > 0;
    const wantWallet = body.useWallet === true || Number(body.useWallet) > 0 || requestedMethod === 'WALLET';
    if (!Array.isArray(body.items) || !body.items.length || body.items.length > 50) return fail(res, 400, 'Your cart is empty or too large.');
    const quantities = new Map();
    const variantsMap = new Map();
    for (const item of body.items) {
      const id = Number(item.id), quantity = Math.floor(Number(item.quantity));
      if (!Number.isInteger(id) || !Number.isInteger(quantity) || quantity < 1 || quantity > 20) return fail(res, 400, 'One of the item quantities is invalid.');
      quantities.set(id, (quantities.get(id) || 0) + quantity);
      if (item.variant) variantsMap.set(id, text(item.variant, 32));
    }
    try {
      db.exec('BEGIN IMMEDIATE');
      const lines = [];
      for (const [id, quantity] of quantities) {
        const p = db.prepare('SELECT id,seller_id,title,image,price,stock,delivery_charge,is_instant,instant_mins,requires_rx FROM products WHERE id=? AND is_active=1').get(id);
        if (!p) throw Object.assign(new Error('A product in your cart is no longer available.'), { status: 409 });
        if (quantity > p.stock) throw Object.assign(new Error(`${p.title} has only ${p.stock} left.`), { status: 409 });
        lines.push({ ...p, quantity });
      }
      const needsRx = lines.some(l => Number(l.requires_rx) === 1);
      const prescriptionImg = cleanImageStr(body.prescriptionImg || body.prescription_img || '');
      if (needsRx && !validProductImage(prescriptionImg)) {
        throw Object.assign(new Error('One or more medical items require a valid Doctor Prescription (Rx) photo upload.'), { status: 400 });
      }
      const allInstant = lines.length > 0 && lines.every(l => Number(l.is_instant) === 1);
      const deliveryMode = (allInstant || String(body.deliveryMode || '').toUpperCase() === 'INSTANT') && allInstant ? 'INSTANT' : 'STANDARD';
      const initialEtaMins = deliveryMode === 'INSTANT' ? Math.max(10, ...lines.map(l => Number(l.instant_mins || 15))) : 45;
      const subtotal = lines.reduce((sum, item) => sum + Number(item.price) * item.quantity, 0);
      const coupon = evaluateCoupon(body.couponCode, subtotal, user.id);
      const discountedSubtotal = Math.max(0, subtotal - coupon.discount);
      const userBalRow = db.prepare('SELECT super_coins, wallet_balance FROM users WHERE id=?').get(user.id);
      const coinBal = Number(userBalRow?.super_coins ?? 0);
      const cashWalletBal = Number(userBalRow?.wallet_balance ?? 0);
      const maxRedeem = Math.min(coinBal, Math.floor(discountedSubtotal * 0.5));
      const reqCoins = typeof body.redeemCoins === 'number' ? Math.floor(body.redeemCoins) : maxRedeem;
      const coinsUsed = wantCoins ? Math.max(0, Math.min(maxRedeem, reqCoins)) : 0;
      const coinsDiscount = coinsUsed; // 1 SuperCoin = Rs 1
      const afterCoins = Math.max(0, discountedSubtotal - coinsDiscount);
      const shipping = computeOrderShipping(lines, discountedSubtotal);
      const total = Number((afterCoins + shipping).toFixed(2));

      const reqWalletAmt = typeof body.useWallet === 'number' ? Number(body.useWallet) : cashWalletBal;
      const walletUsed = wantWallet ? Number(Math.max(0, Math.min(cashWalletBal, total, reqWalletAmt)).toFixed(2)) : 0;
      const payableAfterWallet = Number(Math.max(0, total - walletUsed).toFixed(2));

      let paymentMethod = requestedMethod;
      let finalPaymentRef = paymentRef;
      let paymentStatus = 'COD';
      if (payableAfterWallet <= 0 && walletUsed > 0) {
        paymentMethod = 'WALLET';
        finalPaymentRef = '';
        paymentStatus = 'PAID';
      } else {
        if (paymentMethod === 'WALLET') {
          throw Object.assign(new Error(`Insufficient Wallet balance (₹${cashWalletBal}). Choose UPI, Card or COD for the remaining ₹${payableAfterWallet}.`), { status: 400 });
        }
        if (paymentMethod !== 'COD') {
          if (!/^[A-Za-z0-9._-]{6,60}$/.test(finalPaymentRef)) {
            throw Object.assign(new Error(`Complete ${paymentMethod} verification first (enter a valid 6–60 character alphanumeric UTR / Reference).`), { status: 400 });
          }
          const dupRef = db.prepare("SELECT id FROM orders WHERE LOWER(payment_ref)=LOWER(?) AND status!='CANCELLED' AND payment_ref!='' LIMIT 1").get(finalPaymentRef);
          if (dupRef) {
            throw Object.assign(new Error('This UTR / Transaction Reference has already been used on another order.'), { status: 409 });
          }
          paymentStatus = 'PENDING_VERIFICATION';
        }
      }

      const c = coordsForPincode(cleanAddress.pincode);
      const instantHub = getInstantHubConfig();
      const rawCustLat = body.customerLat !== undefined && body.customerLat !== '' ? Number(body.customerLat) : NaN;
      const rawCustLng = body.customerLng !== undefined && body.customerLng !== '' ? Number(body.customerLng) : NaN;
      const hasRealCustGps = Number.isFinite(rawCustLat) && Number.isFinite(rawCustLng) && rawCustLat >= -90 && rawCustLat <= 90 && rawCustLng >= -180 && rawCustLng <= 180;
      const destLatVal = hasRealCustGps ? Number(rawCustLat.toFixed(6)) : c.destLat;
      const destLngVal = hasRealCustGps ? Number(rawCustLng.toFixed(6)) : c.destLng;
      if (deliveryMode === 'INSTANT') {
        const distFromHub = hasRealCustGps
          ? haversineKm(destLatVal, destLngVal, instantHub.hubLat, instantHub.hubLng)
          : (cleanAddress.pincode === instantHub.hubPincode ? 0.8 : haversineKm(c.destLat, c.destLng, instantHub.hubLat, instantHub.hubLng));
        if (!Number.isFinite(distFromHub) || distFromHub > instantHub.maxKm) {
          throw Object.assign(
            new Error(`⚡ 15-Min Instant Delivery is only available within ${instantHub.maxKm} km of ${instantHub.hubLabel} (PIN ${instantHub.hubPincode}). Your location is ${Number.isFinite(distFromHub) ? `${distFromHub.toFixed(1)} km` : 'outside'} away.`),
            { status: 400 }
          );
        }
      }
      const nearestHub = deliveryMode === 'INSTANT'
        ? { hubId: null, hubName: instantHub.hubLabel, hubAddress: instantHub.hubPincode, hubLat: instantHub.hubLat, hubLng: instantHub.hubLng }
        : findNearestActiveHub(destLatVal, destLngVal, cleanAddress.pincode);
      const dispatchHubLat = nearestHub.hubLat;
      const dispatchHubLng = nearestHub.hubLng;
      const dispatchHubLabel = nearestHub.hubName;
      const custLocLabel = hasRealCustGps ? (text(body.customerLocLabel, 120) || 'Customer Live GPS at Checkout') : '';
      const nowIso = new Date().toISOString();
      const order = db.prepare(`INSERT INTO orders(user_id,status,subtotal,shipping,total,discount,coupon_code,coins_used,coins_discount,wallet_used,payment_method,payment_ref,payment_status,delivery_mode,prescription_img,address_json,hub_id,hub_name,hub_lat,hub_lng,hub_address,dp_lat,dp_lng,dp_location_label,dp_eta_mins,dp_updated_at,dest_lat,dest_lng,cust_gps_shared,cust_loc_updated_at,cust_loc_label)
        VALUES(?,'CONFIRMED',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(user.id, subtotal, shipping, total, coupon.discount + coinsDiscount, coupon.code, coinsUsed, coinsDiscount, walletUsed, paymentMethod, finalPaymentRef, paymentStatus, deliveryMode, prescriptionImg, JSON.stringify(cleanAddress), nearestHub.hubId, dispatchHubLabel, dispatchHubLat, dispatchHubLng, nearestHub.hubAddress || '', dispatchHubLat, dispatchHubLng, deliveryMode === 'INSTANT' ? `⚡ Instant ${initialEtaMins}-Min Dispatch · ${dispatchHubLabel}` : `Ready at ${dispatchHubLabel}`, initialEtaMins, nowIso, destLatVal, destLngVal, hasRealCustGps ? 1 : 0, hasRealCustGps ? nowIso : '', custLocLabel);
      const orderId = Number(order.lastInsertRowid);
      if (coupon.referralId) {
        db.prepare('UPDATE referrals SET is_used=1, used_order_id=? WHERE id=?').run(orderId, coupon.referralId);
      }
      const insertItem = db.prepare('INSERT INTO order_items(order_id,product_id,title,image,price,quantity,variant) VALUES(?,?,?,?,?,?,?)');
      const updateStock = db.prepare('UPDATE products SET stock=stock-? WHERE id=?');
      for (const item of lines) { insertItem.run(orderId, item.id, item.title, item.image, item.price, item.quantity, variantsMap.get(item.id) || ''); updateStock.run(item.quantity, item.id); }
      db.prepare('UPDATE users SET super_coins=MAX(0, super_coins - ? + 25) WHERE id=?').run(coinsUsed, user.id);
      let updatedWalletBalance = cashWalletBal;
      if (walletUsed > 0) {
        updatedWalletBalance = creditOrDebitUserWallet({
          userId: user.id,
          orderId,
          type: 'DEBIT',
          amount: walletUsed,
          reason: `Paid towards Order #${orderId} via SHOPNEX Wallet`,
          createdBy: 'Customer Checkout',
        });
      }
      const updatedCoins = Number(db.prepare('SELECT super_coins FROM users WHERE id=?').get(user.id)?.super_coins ?? 0);
      recordTrackingEvent({ orderId, status: 'CONFIRMED', label: deliveryMode === 'INSTANT' ? `⚡ Instant ${initialEtaMins}-Min Order Confirmed · ${c.hubLabel}` : `Order Confirmed · ${c.hubLabel}`, lat: c.hubLat, lng: c.hubLng, etaMins: initialEtaMins, updatedBy: 'System' });
      const itemSummaryNotif = lines.map(i => `${i.title} ×${i.quantity}`).join(', ');
      notifyRoles(['admin', 'manager'], {
        orderId,
        type: 'ORDER',
        title: deliveryMode === 'INSTANT' ? `⚡ INSTANT ${initialEtaMins}m Order #${orderId} · ₹${Math.round(total)}` : `🛒 New Order #${orderId} · ₹${Math.round(total)}`,
        message: `${cleanAddress.name} ordered ${itemSummaryNotif} (${paymentMethod}).`,
        linkTab: 'orders',
      });
      if (deliveryMode === 'INSTANT') {
        notifyRoles(['delivery'], {
          orderId,
          type: 'DELIVERY',
          title: `⚡ INSTANT ${initialEtaMins}-MIN PICKUP: Order #${orderId}`,
          message: `Express pickup ready for ${cleanAddress.city} (${cleanAddress.pincode}) — Claim now!`,
          linkTab: 'orders',
        });
      }
      const sellerMap = new Map();
      for (const line of lines) {
        if (line.seller_id) {
          const prev = sellerMap.get(line.seller_id) || [];
          prev.push(`${line.title} ×${line.quantity}`);
          sellerMap.set(line.seller_id, prev);
        }
      }
      for (const [sid, sItems] of sellerMap) {
        notifyUsers([sid], {
          orderId,
          type: 'ORDER',
          title: `🛍️ New Sale! Order #${orderId}`,
          message: `Customer ${cleanAddress.name} ordered your item(s): ${sItems.join(', ')}.`,
          linkTab: 'orders',
        });
      }
      db.exec('COMMIT');

      let orderEmailSent = false;
      const smtp = getSmtpConfig();
      if (smtp.configured && user.email) {
        try {
          const itemSummary = lines.map(i => `${i.title} x${i.quantity}`).join(', ');
          await sendOtpEmail({
            to: user.email,
            recipientName: cleanAddress.name || user.name || 'Customer',
            purpose: 'order_placed',
            orderId,
            itemSummary,
            orderTotal: Math.round(total),
          });
          orderEmailSent = true;
        } catch (err) {
          console.error('Order placed confirmation email warning:', err.message);
        }
      }
      return sendJson(res, 201, {
        order: db.prepare('SELECT id,status,subtotal,discount,coupon_code,coins_used,coins_discount,wallet_used,shipping,total,payment_method,payment_ref,payment_status,created_at FROM orders WHERE id=?').get(orderId),
        superCoins: updatedCoins,
        walletBalance: updatedWalletBalance,
        walletUsed,
        coinsUsed,
        coinsDiscount,
        orderEmailSent,
      });
    } catch (err) { try { db.exec('ROLLBACK'); } catch {} return fail(res, err.status || 500, err.status ? err.message : 'Could not place the order.'); }
  }
  if (path === '/api/delivery/heartbeat' && method === 'POST') {
    if (!user || user.role !== 'delivery') return fail(res, user ? 403 : 401, 'Delivery Partner access required.');
    const body = await readBody(req);
    const lat = Number(body.lat);
    const lng = Number(body.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      return fail(res, 400, 'Valid GPS coordinates required.');
    }
    const label = text(body.label, 120) || 'Rider Live GPS';
    const nowIso = new Date().toISOString();
    db.prepare('UPDATE users SET last_lat=?, last_lng=?, last_loc_label=?, last_loc_at=? WHERE id=?')
      .run(Number(lat.toFixed(6)), Number(lng.toFixed(6)), label, nowIso, user.id);
    return sendJson(res, 200, { ok: true, lat, lng, updatedAt: nowIso });
  }

  if (path === '/api/hubs' && method === 'GET') {
    if (!user || !['delivery', 'manager', 'admin'].includes(user.role)) {
      return fail(res, user ? 403 : 401, 'Hub locations are visible only to Delivery Partners and Admin.');
    }
    const rawLat = Number(url.searchParams.get('lat'));
    const rawLng = Number(url.searchParams.get('lng'));
    const hasPos = Number.isFinite(rawLat) && Number.isFinite(rawLng);
    let hubs = db.prepare('SELECT * FROM hubs WHERE is_active=1 ORDER BY id DESC').all().map(h => {
      const distanceKm = hasPos ? haversineKm(rawLat, rawLng, Number(h.lat), Number(h.lng)) : null;
      return { ...h, distanceKm };
    });
    if (hasPos) {
      hubs.sort((a, b) => (a.distanceKm ?? 99999) - (b.distanceKm ?? 99999));
    }
    hubs = hubs.map((h, idx) => ({ ...h, isNearest: hasPos && idx === 0 }));
    return sendJson(res, 200, { hubs });
  }

  if (path === '/api/orders' && method === 'GET') {
    if (!user) return fail(res, 401, 'Sign in to view orders.');
    const mineOnly = url.searchParams.get('mine') === '1';
    let rows;
    if (mineOnly) {
      rows = db.prepare(`SELECT o.*,dp.name AS delivery_partner_name,dp.phone AS delivery_partner_phone,dp.avatar AS delivery_partner_avatar,rp.name AS return_partner_name
        FROM orders o LEFT JOIN users dp ON dp.id=o.delivery_partner_id LEFT JOIN users rp ON rp.id=o.return_partner_id
        WHERE o.user_id=? ORDER BY o.created_at DESC LIMIT 50`).all(user.id);
    } else if (['admin', 'manager'].includes(user.role)) {
      rows = db.prepare(`SELECT o.*,u.name AS customer_name,u.email AS customer_email,u.phone AS customer_phone,
        dp.name AS delivery_partner_name,dp.phone AS delivery_partner_phone,rp.name AS return_partner_name
        FROM orders o JOIN users u ON u.id=o.user_id
        LEFT JOIN users dp ON dp.id=o.delivery_partner_id
        LEFT JOIN users rp ON rp.id=o.return_partner_id
        ORDER BY o.created_at DESC LIMIT 200`).all();
    } else if (user.role === 'delivery') {
      rows = db.prepare(`SELECT o.*,u.name AS customer_name,u.email AS customer_email,u.phone AS customer_phone,
        dp.name AS delivery_partner_name,rp.name AS return_partner_name
        FROM orders o JOIN users u ON u.id=o.user_id
        LEFT JOIN users dp ON dp.id=o.delivery_partner_id
        LEFT JOIN users rp ON rp.id=o.return_partner_id
        WHERE o.delivery_partner_id=?
          OR (o.status IN ('CONFIRMED','PACKED') AND o.delivery_partner_id IS NULL)
          OR (o.return_status IN ('RETURN_REQUESTED','REPLACEMENT_REQUESTED') AND o.return_partner_id IS NULL)
          OR (o.return_partner_id=? AND o.return_status!='')
        ORDER BY CASE WHEN o.return_status IN ('RETURN_REQUESTED','REPLACEMENT_REQUESTED','PICKUP_ASSIGNED','PICKED_UP') THEN 0 WHEN o.delivery_partner_id=? THEN 1 ELSE 2 END, o.created_at DESC LIMIT 120`).all(user.id, user.id, user.id);
    } else if (user.role === 'seller') {
      rows = db.prepare(`SELECT DISTINCT o.*,u.name AS customer_name FROM orders o JOIN users u ON u.id=o.user_id
        JOIN order_items i ON i.order_id=o.id JOIN products p ON p.id=i.product_id WHERE p.seller_id=? ORDER BY o.created_at DESC LIMIT 100`).all(user.id);
    } else {
      rows = db.prepare(`SELECT o.*,dp.name AS delivery_partner_name,dp.phone AS delivery_partner_phone,dp.avatar AS delivery_partner_avatar,rp.name AS return_partner_name
        FROM orders o LEFT JOIN users dp ON dp.id=o.delivery_partner_id LEFT JOIN users rp ON rp.id=o.return_partner_id
        WHERE o.user_id=? ORDER BY o.created_at DESC LIMIT 50`).all(user.id);
    }
    const items = db.prepare('SELECT i.*,p.seller_id FROM order_items i JOIN products p ON p.id=i.product_id WHERE order_id=?');
    const canSeeHub = !mineOnly && ['admin', 'manager', 'delivery'].includes(user.role);
    const sanitizeOrderRow = (order) => {
      const { delivery_otp_hash, delivery_otp_expires, delivery_otp_preview, customer_email, hub_id, hub_name, hub_lat, hub_lng, hub_address, ...rest } = order;
      const out = {
        ...rest,
        customer_email: ['admin', 'manager'].includes(user.role) ? customer_email : undefined,
        customer_email_masked: customer_email ? customer_email.replace(/^(.)([^@]*)(@.*)$/, (_, a, b, c) => `${a}${'*'.repeat(Math.min(6, Math.max(2, b.length)))}${c}`) : '',
        delivery_otp_active: Boolean(delivery_otp_hash && Number(delivery_otp_expires) > Date.now()),
        delivery_otp_preview: order.user_id === user.id ? (delivery_otp_preview || '') : undefined,
        ...(canSeeHub ? { hub_id, hub_name, hub_lat, hub_lng, hub_address } : {}),
      };
      return out;
    };
    const visibleRows = (!mineOnly && user.role === 'seller')
      ? rows.map(order => ({ ...sanitizeOrderRow(order), items: items.all(order.id).filter(item => item.seller_id === user.id) }))
      : rows.map(order => ({ ...sanitizeOrderRow(order), items: items.all(order.id) }));
    const deliveryPartners = ['admin', 'manager'].includes(user.role)
      ? db.prepare("SELECT id,name,email,phone FROM users WHERE role='delivery' AND is_active=1 ORDER BY name").all()
      : undefined;
    const hubs = canSeeHub ? db.prepare('SELECT * FROM hubs WHERE is_active=1 ORDER BY id DESC').all() : undefined;
    return sendJson(res, 200, { orders: visibleRows, deliveryPartners, hubs });
  }
  const assignDeliveryMatch = path.match(/^\/api\/orders\/(\d+)\/assign-delivery$/);
  if (assignDeliveryMatch && method === 'PATCH') {
    if (!user || !['manager', 'admin'].includes(user.role)) return fail(res, user ? 403 : 401, 'Manager or Admin access is required.');
    const id = Number(assignDeliveryMatch[1]);
    const body = await readBody(req);
    const partnerId = Number(body.partnerId) || null;
    if (partnerId) {
      const partner = db.prepare("SELECT id FROM users WHERE id=? AND role='delivery' AND is_active=1").get(partnerId);
      if (!partner) return fail(res, 400, 'Select an active Delivery Partner account.');
    }
    const orderInfo = db.prepare('SELECT id,total,address_json FROM orders WHERE id=?').get(id);
    if (!orderInfo) return fail(res, 404, 'Order not found.');
    const result = db.prepare('UPDATE orders SET delivery_partner_id=? WHERE id=?').run(partnerId, id);
    if (result.changes && partnerId) {
      let addr = {};
      try { addr = JSON.parse(orderInfo.address_json || '{}'); } catch {}
      notifyUsers([partnerId], {
        orderId: id,
        type: 'DELIVERY',
        title: `🚚 New Delivery Assigned: Order #${id}`,
        message: `Assigned by ${user.name} · Deliver to ${[addr.city, addr.pincode].filter(Boolean).join(' ') || 'Customer'} (₹${Math.round(Number(orderInfo.total || 0))}).`,
        linkTab: 'orders',
      });
    }
    return result.changes ? sendJson(res, 200, { ok: true }) : fail(res, 404, 'Order not found.');
  }
  const claimOrderMatch = path.match(/^\/api\/orders\/(\d+)\/claim$/);
  if (claimOrderMatch && method === 'POST') {
    if (!user || user.role !== 'delivery') return fail(res, user ? 403 : 401, 'Delivery Partner access required.');
    const id = Number(claimOrderMatch[1]);
    const order = db.prepare('SELECT id,user_id,status,delivery_partner_id,dp_lat,dp_lng FROM orders WHERE id=?').get(id);
    if (!order) return fail(res, 404, 'Order not found.');
    if (order.delivery_partner_id && order.delivery_partner_id !== user.id) return fail(res, 409, 'This order is already assigned to another Delivery Partner.');
    if (!['CONFIRMED', 'PACKED'].includes(order.status)) return fail(res, 409, 'Only CONFIRMED or PACKED orders can be claimed for delivery.');
    const nowIso = new Date().toISOString();
    const label = 'Picked up by Delivery Partner · En Route';
    db.prepare('UPDATE orders SET delivery_partner_id=?, status=?, dp_location_label=?, dp_eta_mins=24, dp_updated_at=? WHERE id=?').run(user.id, 'SHIPPED', label, nowIso, id);
    recordTrackingEvent({ orderId: id, status: 'SHIPPED', label, lat: order.dp_lat, lng: order.dp_lng, etaMins: 24, updatedBy: user.name });
    notifyUsers([order.user_id], {
      orderId: id,
      type: 'DELIVERY',
      title: `🛵 Order #${id} Out for Delivery!`,
      message: `${user.name} picked up your order and is on the way.`,
      linkTab: 'orders',
    });
    notifyRoles(['admin', 'manager'], {
      orderId: id,
      type: 'DELIVERY',
      title: `🚚 Order #${id} Claimed by ${user.name}`,
      message: `Delivery partner ${user.name} started delivery for Order #${id}.`,
      linkTab: 'orders',
    });
    return sendJson(res, 200, { ok: true });
  }
  async function completeDeliveryWithOtp({ order, otp, notes, obdChecked = false, actorName, actorId }) {
    const cleanOtp = String(otp || '').trim();
    if (!/^\d{6}$/.test(cleanOtp)) {
      throw Object.assign(new Error('Enter the 6-digit Delivery OTP from the customer.'), { status: 400 });
    }
    if (!order.delivery_otp_hash || Number(order.delivery_otp_expires) < Date.now()) {
      deliveryOtpAttempts.delete(order.id);
      throw Object.assign(new Error('Delivery OTP expired or not sent yet. Click "Send Delivery OTP" first.'), { status: 401 });
    }
    if (digest(`${order.id}:${cleanOtp}`) !== order.delivery_otp_hash) {
      const prev = deliveryOtpAttempts.get(order.id);
      const nextCount = (prev && prev.hash === order.delivery_otp_hash ? prev.count : 0) + 1;
      if (nextCount >= 5) {
        deliveryOtpAttempts.delete(order.id);
        db.prepare("UPDATE orders SET delivery_otp_hash='', delivery_otp_expires=0, delivery_otp_preview='' WHERE id=?").run(order.id);
        throw Object.assign(new Error('Too many wrong Delivery OTP attempts. Send a fresh OTP to the customer.'), { status: 401 });
      }
      deliveryOtpAttempts.set(order.id, { hash: order.delivery_otp_hash, count: nextCount });
      throw Object.assign(new Error(`Incorrect Delivery OTP (${5 - nextCount} tries left).`), { status: 401 });
    }
    deliveryOtpAttempts.delete(order.id);
    const nowIso = new Date().toISOString();
    const label = obdChecked ? 'Delivered · Open Box Inspected & OTP Verified' : 'Delivered · Customer OTP Verified at Doorstep';
    const noteText = notes || (obdChecked ? 'Open Box Delivery inspected & confirmed via OTP' : 'Handover confirmed via Customer Gmail OTP');
    db.prepare(`UPDATE orders SET delivery_partner_id=COALESCE(delivery_partner_id,?), status='DELIVERED', delivery_notes=?, obd_checked=?,
      dp_lat=dest_lat, dp_lng=dest_lng, dp_location_label=?, dp_eta_mins=0, dp_updated_at=?, delivered_at=?,
      delivery_otp_hash='', delivery_otp_expires=0, delivery_otp_preview='' WHERE id=?`)
      .run(actorId, noteText, obdChecked ? 1 : 0, label, nowIso, nowIso, order.id);
    recordTrackingEvent({
      orderId: order.id,
      status: 'DELIVERED',
      label,
      lat: order.dest_lat,
      lng: order.dest_lng,
      etaMins: 0,
      note: noteText,
      updatedBy: actorName,
    });
    notifyUsers([order.user_id], {
      orderId: order.id,
      type: 'DELIVERY',
      title: `✅ Order #${order.id} Delivered!`,
      message: `Handover confirmed by ${actorName}. Thank you for shopping with SHOPNEX!`,
      linkTab: 'orders',
    });
    notifyRoles(['admin', 'manager'], {
      orderId: order.id,
      type: 'DELIVERY',
      title: `✅ Order #${order.id} Delivered`,
      message: `${actorName} verified OTP and completed delivery for Order #${order.id}.`,
      linkTab: 'orders',
    });

    let deliveredEmailSent = false;
    const smtp = getSmtpConfig();
    if (smtp.configured) {
      try {
        const cust = db.prepare('SELECT name,email FROM users WHERE id=?').get(order.user_id);
        const items = db.prepare('SELECT title,quantity FROM order_items WHERE order_id=?').all(order.id);
        const itemSummary = items.map(i => `${i.title} x${i.quantity}`).join(', ');
        if (cust?.email) {
          await sendOtpEmail({
            to: cust.email,
            recipientName: cust.name || 'Customer',
            purpose: 'delivered',
            orderId: order.id,
            itemSummary,
            deliveredBy: actorName,
            orderTotal: order.total ? Math.round(Number(order.total)) : '',
          });
          deliveredEmailSent = true;
        }
      } catch (err) {
        console.error('Delivered confirmation email warning:', err.message);
      }
    }
    return { nowIso, label, deliveredEmailSent };
  }

  const sendDeliveryOtpMatch = path.match(/^\/api\/orders\/(\d+)\/delivery-otp-send$/);
  if (sendDeliveryOtpMatch && method === 'POST') {
    if (!user || !['delivery', 'manager', 'admin'].includes(user.role)) return fail(res, user ? 403 : 401, 'Delivery Partner access required.');
    const id = Number(sendDeliveryOtpMatch[1]);
    if (!enforceRateLimit(res, 'delivOtpSend:order', `${user.id}:${id}`, 6, 15 * 60000, 'Too many Delivery OTP requests for this order.')) return;
    const order = db.prepare(`SELECT o.*, u.name AS customer_name, u.email AS customer_email
      FROM orders o JOIN users u ON u.id=o.user_id WHERE o.id=?`).get(id);
    if (!order) return fail(res, 404, 'Order not found.');
    if (user.role === 'delivery' && order.delivery_partner_id && order.delivery_partner_id !== user.id) {
      return fail(res, 403, 'This order is already assigned to another Delivery Partner.');
    }
    if (order.status === 'CANCELLED' || order.status === 'DELIVERED') {
      return fail(res, 409, `Cannot send Delivery OTP for a ${order.status} order.`);
    }
    const items = db.prepare('SELECT title,quantity FROM order_items WHERE order_id=?').all(id);
    const itemSummary = items.map(i => `${i.title} x${i.quantity}`).join(', ');
    const code = String(Math.floor(100000 + Math.random() * 900000));
    const expiresAt = Date.now() + 10 * 60000;
    const nowIso = new Date().toISOString();
    const smtp = getSmtpConfig();
    const maskedEmail = order.customer_email.replace(/^(.)([^@]*)(@.*)$/, (_, a, b, c) => `${a}${'*'.repeat(Math.min(6, Math.max(2, b.length)))}${c}`);

    if (smtp.configured) {
      try {
        await sendOtpEmail({
          to: order.customer_email,
          code,
          recipientName: order.customer_name || 'Customer',
          purpose: 'delivery',
          orderId: id,
          itemSummary,
        });
      } catch (err) {
        return fail(res, 502, `Could not send Delivery OTP to customer Gmail: ${err.message}`);
      }
    } else if (!smtp.allowPreview) {
      return fail(res, 503, 'Gmail OTP delivery is not configured yet. Ask Admin to configure Gmail App Password in /admin.');
    }

    const previewVal = smtp.configured ? '' : code;
    const assignedPartnerId = user.role === 'delivery' ? (order.delivery_partner_id || user.id) : order.delivery_partner_id;
    const nextStatus = ['CONFIRMED', 'PACKED'].includes(order.status) ? 'SHIPPED' : order.status;
    const label = 'Arrived at Customer Doorstep · Awaiting Delivery OTP';
    db.prepare(`UPDATE orders SET delivery_partner_id=?, status=?, dp_location_label=?, dp_eta_mins=1, dp_updated_at=?,
      delivery_otp_hash=?, delivery_otp_expires=?, delivery_otp_sent_at=?, delivery_otp_preview=? WHERE id=?`)
      .run(assignedPartnerId, nextStatus, label, nowIso, digest(`${id}:${code}`), expiresAt, nowIso, previewVal, id);
    recordTrackingEvent({
      orderId: id,
      status: nextStatus,
      label: `Reached Customer · Delivery OTP sent to ${maskedEmail}`,
      lat: order.dp_lat,
      lng: order.dp_lng,
      etaMins: 1,
      updatedBy: user.name,
    });
    return sendJson(res, 200, {
      ok: true,
      sentVia: smtp.configured ? smtp.provider : 'customer-app',
      maskedEmail,
      expiresInMins: 10,
      message: smtp.configured
        ? `6-digit Delivery OTP sent to customer's Gmail (${maskedEmail}). Ask customer for the OTP to complete delivery.`
        : `SMTP not configured — Delivery OTP delivered inside customer's Order Tracker (${maskedEmail}). Ask customer for the OTP.`,
    });
  }

  const verifyDeliveryOtpMatch = path.match(/^\/api\/orders\/(\d+)\/delivery-otp-verify$/);
  if (verifyDeliveryOtpMatch && method === 'POST') {
    if (!user || !['delivery', 'manager', 'admin'].includes(user.role)) return fail(res, user ? 403 : 401, 'Delivery Partner access required.');
    const id = Number(verifyDeliveryOtpMatch[1]);
    const order = db.prepare('SELECT id,user_id,total,status,delivery_partner_id,dest_lat,dest_lng,delivery_otp_hash,delivery_otp_expires FROM orders WHERE id=?').get(id);
    if (!order) return fail(res, 404, 'Order not found.');
    if (user.role === 'delivery' && order.delivery_partner_id && order.delivery_partner_id !== user.id) {
      return fail(res, 403, 'You can only complete orders assigned to you.');
    }
    if (order.status === 'DELIVERED') return sendJson(res, 200, { ok: true, status: 'DELIVERED' });
    if (order.status === 'CANCELLED') return fail(res, 409, 'Cannot deliver a cancelled order.');
    const body = await readBody(req);
    const notes = text(body.notes, 240);
    const obdChecked = Boolean(body.obdChecked);
    try {
      const done = await completeDeliveryWithOtp({ order, otp: body.otp, notes, obdChecked, actorName: user.name, actorId: user.role === 'delivery' ? user.id : null });
      return sendJson(res, 200, { ok: true, status: 'DELIVERED', ...done });
    } catch (err) {
      return fail(res, err.status || 400, err.message);
    }
  }

  const deliveryUpdateMatch = path.match(/^\/api\/orders\/(\d+)\/delivery-update$/);
  if (deliveryUpdateMatch && method === 'PATCH') {
    if (!user || user.role !== 'delivery') return fail(res, user ? 403 : 401, 'Delivery Partner access required.');
    const id = Number(deliveryUpdateMatch[1]);
    const order = db.prepare('SELECT id,user_id,total,status,delivery_partner_id,dp_lat,dp_lng,dest_lat,dest_lng,dp_location_label,dp_eta_mins,delivery_otp_hash,delivery_otp_expires FROM orders WHERE id=?').get(id);
    if (!order) return fail(res, 404, 'Order not found.');
    if (order.delivery_partner_id && order.delivery_partner_id !== user.id) return fail(res, 403, 'You can only update orders assigned to you.');
    const body = await readBody(req);
    const nextStatus = text(body.status, 30).toUpperCase();
    const notes = text(body.notes, 240);
    const allowed = { CONFIRMED: ['PACKED', 'SHIPPED'], PACKED: ['SHIPPED'], SHIPPED: ['DELIVERED'] };
    if (!allowed[order.status]?.includes(nextStatus)) {
      return fail(res, 409, `Delivery Partner cannot move an order from ${order.status} to ${nextStatus}.`);
    }
    if (nextStatus === 'DELIVERED') {
      try {
        const done = await completeDeliveryWithOtp({ order, otp: body.otp, notes, actorName: user.name, actorId: user.id });
        return sendJson(res, 200, { ok: true, ...done });
      } catch (err) {
        return fail(res, err.status || 400, err.message);
      }
    }
    const nowIso = new Date().toISOString();
    const label = nextStatus === 'SHIPPED'
      ? (order.dp_location_label || 'Out for Delivery · En Route')
      : 'Packed & Ready for Dispatch';
    const etaMins = order.dp_eta_mins ?? 20;
    db.prepare('UPDATE orders SET delivery_partner_id=COALESCE(delivery_partner_id,?), status=?, delivery_notes=? WHERE id=?').run(user.id, nextStatus, notes, id);
    if (nextStatus === 'SHIPPED') {
      db.prepare('UPDATE orders SET dp_location_label=?, dp_updated_at=? WHERE id=?').run(label, nowIso, id);
    }
    recordTrackingEvent({
      orderId: id,
      status: nextStatus,
      label,
      lat: order.dp_lat,
      lng: order.dp_lng,
      etaMins,
      note: notes,
      updatedBy: user.name,
    });
    return sendJson(res, 200, { ok: true });
  }
  const orderLocationMatch = path.match(/^\/api\/orders\/(\d+)\/location$/);
  if (orderLocationMatch && method === 'POST') {
    if (!user || !['delivery', 'manager', 'admin'].includes(user.role)) return fail(res, user ? 403 : 401, 'Delivery Partner, Manager, or Admin access required.');
    const id = Number(orderLocationMatch[1]);
    const order = db.prepare('SELECT id,status,delivery_partner_id,dp_lat,dp_lng,dest_lat,dest_lng,address_json FROM orders WHERE id=?').get(id);
    if (!order) return fail(res, 404, 'Order not found.');
    if (user.role === 'delivery' && order.delivery_partner_id && order.delivery_partner_id !== user.id) {
      return fail(res, 403, 'This order is already assigned to another Delivery Partner.');
    }
    if (order.status === 'CANCELLED' || order.status === 'DELIVERED') return fail(res, 409, `Cannot update live location for a ${order.status} order.`);
    const body = await readBody(req);
    const label = text(body.label, 120) || 'In Transit — Live GPS';
    const note = text(body.note, 240);
    let pin = '560001';
    try { pin = JSON.parse(order.address_json || '{}').pincode || '560001'; } catch {}
    const c = coordsForPincode(pin);
    const destLat = order.dest_lat ?? c.destLat;
    const destLng = order.dest_lng ?? c.destLng;
    const curLat = order.dp_lat ?? c.hubLat;
    const curLng = order.dp_lng ?? c.hubLng;
    let lat = body.lat !== undefined && body.lat !== null && body.lat !== '' ? Number(body.lat) : NaN;
    let lng = body.lng !== undefined && body.lng !== null && body.lng !== '' ? Number(body.lng) : NaN;
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      // Smoothly move marker 25% closer to customer doorstep on manual checkpoint updates without hardware GPS
      lat = Number((curLat + (destLat - curLat) * 0.25).toFixed(5));
      lng = Number((curLng + (destLng - curLng) * 0.25).toFixed(5));
    }
    if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      return fail(res, 400, 'Provide valid GPS latitude and longitude.');
    }
    const distKm = haversineKm(lat, lng, destLat, destLng);
    const etaMins = (body.autoEta === true || body.etaMins === undefined || body.etaMins === null || body.etaMins === '')
      ? estimateEtaMins(distKm)
      : (Number.isFinite(Number(body.etaMins)) ? Math.max(0, Math.round(Number(body.etaMins))) : 15);
    const nextStatus = ['CONFIRMED', 'PACKED'].includes(order.status) ? 'SHIPPED' : order.status;
    const nowIso = new Date().toISOString();
    const assignedPartnerId = user.role === 'delivery' ? (order.delivery_partner_id || user.id) : order.delivery_partner_id;
    db.prepare('UPDATE orders SET delivery_partner_id=?, dp_lat=?, dp_lng=?, dp_location_label=?, dp_eta_mins=?, dp_updated_at=?, status=?, delivery_notes=CASE WHEN ?!=\'\' THEN ? ELSE delivery_notes END WHERE id=?')
      .run(assignedPartnerId, lat, lng, label, etaMins, nowIso, nextStatus, note, note, id);
    if (assignedPartnerId) {
      db.prepare('UPDATE users SET last_lat=?, last_lng=?, last_loc_label=?, last_loc_at=? WHERE id=?')
        .run(Number(lat.toFixed(6)), Number(lng.toFixed(6)), label, nowIso, assignedPartnerId);
    }
    recordTrackingEvent({ orderId: id, status: nextStatus, label, lat, lng, etaMins, note, updatedBy: user.name });
    return sendJson(res, 200, { ok: true, status: nextStatus, dpLat: lat, dpLng: lng, locationLabel: label, etaMins, distanceKm: distKm, updatedAt: nowIso });
  }
  const custLocMatch = path.match(/^\/api\/orders\/(\d+)\/customer-location$/);
  if (custLocMatch && method === 'POST') {
    if (!user) return fail(res, 401, 'Sign in to share your live location.');
    const id = Number(custLocMatch[1]);
    const order = db.prepare('SELECT id,user_id,status,dp_lat,dp_lng FROM orders WHERE id=?').get(id);
    if (!order) return fail(res, 404, 'Order not found.');
    if (order.user_id !== user.id && !['manager', 'admin'].includes(user.role)) {
      return fail(res, 403, 'You can only update your own order location.');
    }
    if (order.status === 'CANCELLED' || order.status === 'DELIVERED') {
      return fail(res, 409, `Cannot update location for a ${order.status} order.`);
    }
    const body = await readBody(req);
    const lat = Number(body.lat);
    const lng = Number(body.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      return fail(res, 400, 'Provide valid GPS coordinates (latitude and longitude).');
    }
    const cleanLat = Number(lat.toFixed(6));
    const cleanLng = Number(lng.toFixed(6));
    const label = text(body.label, 120) || 'Customer Live Location';
    const nowIso = new Date().toISOString();
    const distKm = Number.isFinite(Number(order.dp_lat)) && Number.isFinite(Number(order.dp_lng))
      ? haversineKm(Number(order.dp_lat), Number(order.dp_lng), cleanLat, cleanLng)
      : null;
    const etaMins = distKm !== null ? estimateEtaMins(distKm) : null;
    db.prepare('UPDATE orders SET dest_lat=?, dest_lng=?, cust_gps_shared=1, cust_loc_updated_at=?, cust_loc_label=?, dp_eta_mins=COALESCE(?, dp_eta_mins) WHERE id=?')
      .run(cleanLat, cleanLng, nowIso, label, etaMins, id);
    recordTrackingEvent({
      orderId: id,
      status: order.status,
      label: `🏠 Customer Shared Live GPS (${label})`,
      lat: cleanLat,
      lng: cleanLng,
      etaMins,
      updatedBy: user.name,
    });
    return sendJson(res, 200, { ok: true, destLat: cleanLat, destLng: cleanLng, custGpsShared: true, custLocLabel: label, custUpdatedAt: nowIso, distanceKm: distKm, etaMins });
  }
  const orderRouteMatch = path.match(/^\/api\/orders\/(\d+)\/route$/);
  if (orderRouteMatch && method === 'GET') {
    if (!user) return fail(res, 401, 'Sign in to load route.');
    const id = Number(orderRouteMatch[1]);
    const order = db.prepare('SELECT id,user_id,delivery_partner_id,return_partner_id,dp_lat,dp_lng,dest_lat,dest_lng,address_json FROM orders WHERE id=?').get(id);
    if (!order) return fail(res, 404, 'Order not found.');
    const allowed = order.user_id === user.id || order.delivery_partner_id === user.id || order.return_partner_id === user.id || ['manager', 'admin'].includes(user.role);
    if (!allowed) return fail(res, 403, 'Access denied.');
    let addr = {};
    try { addr = JSON.parse(order.address_json || '{}'); } catch {}
    const c = coordsForPincode(addr.pincode || '560001');
    const dpLat = Number(order.dp_lat ?? c.hubLat);
    const dpLng = Number(order.dp_lng ?? c.hubLng);
    const destLat = Number(order.dest_lat ?? c.destLat);
    const destLng = Number(order.dest_lng ?? c.destLng);
    const straightKm = haversineKm(dpLat, dpLng, destLat, destLng);
    try {
      const osrmUrl = `https://router.project-osrm.org/route/v1/driving/${dpLng},${dpLat};${destLng},${destLat}?overview=full&geometries=geojson`;
      const r = await fetch(osrmUrl, { signal: AbortSignal.timeout(3500), headers: { 'User-Agent': 'SHOPNEX-LiveTracker/1.0' } });
      if (r.ok) {
        const data = await r.json();
        const route = data?.routes?.[0];
        const coords = route?.geometry?.coordinates;
        if (Array.isArray(coords) && coords.length >= 2) {
          const roadKm = Number(((Number(route.distance) || 0) / 1000).toFixed(2)) || straightKm;
          const roadMins = Math.max(1, Math.round((Number(route.duration) || 0) / 60));
          return sendJson(res, 200, {
            ok: true,
            fallback: false,
            points: coords.map(([lng, lat]) => [Number(lat.toFixed(5)), Number(lng.toFixed(5))]),
            distanceKm: roadKm,
            etaMins: roadMins,
          });
        }
      }
    } catch {}
    return sendJson(res, 200, {
      ok: true,
      fallback: true,
      points: [[dpLat, dpLng], [destLat, destLng]],
      distanceKm: straightKm,
      etaMins: estimateEtaMins(straightKm),
    });
  }
  const orderTrackingMatch = path.match(/^\/api\/orders\/(\d+)\/tracking$/);
  if (orderTrackingMatch && method === 'GET') {
    if (!user) return fail(res, 401, 'Sign in to view live order tracking.');
    const id = Number(orderTrackingMatch[1]);
    const order = db.prepare(`SELECT o.*, dp.name AS delivery_partner_name, dp.phone AS delivery_partner_phone, dp.avatar AS delivery_partner_avatar,
      rp.name AS return_partner_name
      FROM orders o LEFT JOIN users dp ON dp.id=o.delivery_partner_id LEFT JOIN users rp ON rp.id=o.return_partner_id WHERE o.id=?`).get(id);
    if (!order) return fail(res, 404, 'Order not found.');
    const allowed = order.user_id === user.id || order.delivery_partner_id === user.id || order.return_partner_id === user.id || ['manager', 'admin'].includes(user.role);
    if (!allowed) return fail(res, 403, 'You do not have access to this order tracking.');
    let addr = {};
    try { addr = JSON.parse(order.address_json || '{}'); } catch {}
    const c = coordsForPincode(addr.pincode || '560001');
    const items = db.prepare('SELECT product_id,title,image,price,quantity FROM order_items WHERE order_id=?').all(id);
    const events = db.prepare('SELECT id,status,location_label,lat,lng,eta_mins,note,updated_by,created_at FROM order_tracking_events WHERE order_id=? ORDER BY id DESC LIMIT 30').all(id);
    const canSeeHub = ['delivery', 'manager', 'admin'].includes(user.role);
    const actualHubLat = order.hub_lat ?? c.hubLat;
    const actualHubLng = order.hub_lng ?? c.hubLng;
    const actualHubLabel = order.hub_name || c.hubLabel;
    const destLatVal = order.dest_lat ?? c.destLat;
    const destLngVal = order.dest_lng ?? c.destLng;
    const dpLatVal = order.dp_lat ?? actualHubLat;
    const dpLngVal = order.dp_lng ?? actualHubLng;
    return sendJson(res, 200, {
      id: order.id,
      status: order.status,
      showHub: canSeeHub,
      hubLat: canSeeHub ? actualHubLat : null,
      hubLng: canSeeHub ? actualHubLng : null,
      hubLabel: canSeeHub ? actualHubLabel : '',
      hubAddress: canSeeHub ? (order.hub_address || '') : '',
      destLat: destLatVal,
      destLng: destLngVal,
      dpLat: dpLatVal,
      dpLng: dpLngVal,
      distanceKm: haversineKm(dpLatVal, dpLngVal, destLatVal, destLngVal),
      custGpsShared: Boolean(order.cust_gps_shared),
      custLocLabel: order.cust_loc_label || '',
      custUpdatedAt: order.cust_loc_updated_at || '',
      locationLabel: order.dp_location_label || c.hubLabel,
      etaMins: order.dp_eta_mins ?? (order.status === 'DELIVERED' ? 0 : 25),
      updatedAt: order.dp_updated_at || order.created_at,
      deliveredAt: order.delivered_at || '',
      returnStatus: order.return_status || '',
      returnType: order.return_type || '',
      returnReason: order.return_reason || '',
      returnRequestedAt: order.return_requested_at || '',
      returnPartnerName: order.return_partner_name || '',
      deliveryPartnerName: order.delivery_partner_name || '',
      deliveryPartnerPhone: order.delivery_partner_phone || '',
      deliveryPartnerAvatar: order.delivery_partner_avatar || '',
      deliveryNotes: order.delivery_notes || '',
      externalRef: order.external_ref || '',
      trackingUrl: order.tracking_url || '',
      deliveryOtpActive: Boolean(order.delivery_otp_hash && Number(order.delivery_otp_expires) > Date.now()),
      deliveryOtpSentAt: order.delivery_otp_sent_at || '',
      deliveryOtpPreview: order.user_id === user.id ? (order.delivery_otp_preview || '') : undefined,
      address: addr,
      items,
      events,
    });
  }
  const orderInvoiceMatch = path.match(/^\/api\/orders\/(\d+)\/invoice$/);
  if (orderInvoiceMatch && method === 'GET') {
    if (!user) return fail(res, 401, 'Sign in to view order invoice.');
    const id = Number(orderInvoiceMatch[1]);
    const order = db.prepare(`SELECT o.*, u.name AS customer_name, u.email AS customer_email, u.phone AS customer_phone
      FROM orders o JOIN users u ON u.id=o.user_id WHERE o.id=?`).get(id);
    if (!order) return fail(res, 404, 'Order not found.');
    const isSellerForOrder = user.role === 'seller'
      && Boolean(db.prepare('SELECT 1 FROM order_items i JOIN products p ON p.id=i.product_id WHERE i.order_id=? AND p.seller_id=? LIMIT 1').get(id, user.id));
    const allowed = order.user_id === user.id || ['admin', 'manager'].includes(user.role) || isSellerForOrder;
    if (!allowed) return fail(res, 403, 'You do not have access to this invoice.');
    let addr = {};
    try { addr = JSON.parse(order.address_json || '{}'); } catch {}
    const allItems = db.prepare('SELECT i.product_id,i.title,i.price,i.quantity,p.seller_id FROM order_items i JOIN products p ON p.id=i.product_id WHERE i.order_id=?').all(id);
    const items = (user.role === 'seller' && order.user_id !== user.id)
      ? allItems.filter(i => i.seller_id === user.id).map(({ seller_id, ...rest }) => rest)
      : allItems.map(({ seller_id, ...rest }) => rest);
    const sellerSubtotal = items.reduce((s, i) => s + Number(i.price) * Number(i.quantity), 0);
    const isSellerView = user.role === 'seller' && order.user_id !== user.id;
    return sendJson(res, 200, {
      invoiceNumber: `SNX-INV-${new Date(order.created_at).getFullYear() || 2026}-${String(order.id).padStart(5, '0')}`,
      order: {
        id: order.id,
        status: order.status,
        subtotal: isSellerView ? sellerSubtotal : Number(order.subtotal),
        shipping: isSellerView ? 0 : Number(order.shipping),
        discount: isSellerView ? 0 : Number(order.discount || 0),
        couponCode: isSellerView ? '' : (order.coupon_code || ''),
        coinsUsed: isSellerView ? 0 : Number(order.coins_used || 0),
        coinsDiscount: isSellerView ? 0 : Number(order.coins_discount || 0),
        walletUsed: isSellerView ? 0 : Number(order.wallet_used || 0),
        refundAmount: isSellerView ? 0 : Number(order.refund_amount || 0),
        total: isSellerView ? sellerSubtotal : Number(order.total),
        paymentMethod: order.payment_method || 'COD',
        paymentRef: order.payment_ref || '',
        paymentStatus: order.payment_status || (order.payment_method === 'COD' ? 'COD' : 'PAID'),
        createdAt: order.created_at,
        deliveredAt: order.delivered_at || '',
      },
      customer: {
        name: addr.name || order.customer_name || 'Customer',
        email: isSellerView ? '' : (order.customer_email || ''),
        phone: isSellerView ? '' : (addr.phone || order.customer_phone || ''),
        address: isSellerView ? { city: addr.city || '', state: addr.state || '', pincode: addr.pincode || '' } : addr,
      },
      items,
      merchant: (() => {
        const pcfg = getPaymentConfig();
        return { name: pcfg.merchantName, upiId: pcfg.upiId, gstin: pcfg.gstin };
      })(),
    });
  }
  const returnRequestMatch = path.match(/^\/api\/orders\/(\d+)\/return-request$/);
  if (returnRequestMatch && method === 'POST') {
    if (!user) return fail(res, 401, 'Sign in to request a return or replacement.');
    const id = Number(returnRequestMatch[1]);
    const order = db.prepare('SELECT id,user_id,status,delivered_at,dp_updated_at,created_at,return_status FROM orders WHERE id=?').get(id);
    if (!order) return fail(res, 404, 'Order not found.');
    if (order.user_id !== user.id && !['manager', 'admin'].includes(user.role)) return fail(res, 403, 'You can only request return for your own orders.');
    if (order.status !== 'DELIVERED') return fail(res, 409, 'Return or replacement is available only after order delivery.');
    if (order.return_status) return fail(res, 409, `A ${order.return_status.toLowerCase()} request is already active for this order.`);
    const refTime = new Date(order.delivered_at || order.dp_updated_at || order.created_at).getTime();
    if (Number.isFinite(refTime) && Date.now() - refTime > 7 * 86400000) {
      return fail(res, 409, 'The 7-day return & replacement window has expired for this order.');
    }
    const body = await readBody(req);
    const returnType = String(body.type || 'RETURN').toUpperCase() === 'REPLACEMENT' ? 'REPLACEMENT' : 'RETURN';
    const reason = text(body.reason, 240);
    if (reason.length < 3) return fail(res, 400, 'Please select or enter a reason for your return/replacement.');
    const returnStatus = returnType === 'REPLACEMENT' ? 'REPLACEMENT_REQUESTED' : 'RETURN_REQUESTED';
    const nowIso = new Date().toISOString();
    db.prepare('UPDATE orders SET return_status=?, return_type=?, return_reason=?, return_requested_at=?, return_partner_id=NULL WHERE id=?')
      .run(returnStatus, returnType, reason, nowIso, id);
    recordTrackingEvent({
      orderId: id,
      status: returnStatus,
      label: `7-Day ${returnType} Requested · Awaiting Reverse Pickup`,
      note: reason,
      updatedBy: user.name,
    });
    notifyRoles(['admin', 'manager', 'delivery'], {
      orderId: id,
      type: 'RETURN',
      title: `🔁 New ${returnType} Request — Order #${id}`,
      message: `${user.name} requested ${returnType.toLowerCase()} (${reason}).`,
      linkTab: 'orders',
    });
    const smtp = getSmtpConfig();
    if (smtp.configured) {
      try {
        const cust = db.prepare('SELECT name,email FROM users WHERE id=?').get(order.user_id);
        const items = db.prepare('SELECT title,quantity FROM order_items WHERE order_id=?').all(id);
        const itemSummary = items.map(i => `${i.title} x${i.quantity}`).join(', ');
        if (cust?.email) {
          await sendOtpEmail({
            to: cust.email,
            recipientName: cust.name || 'Customer',
            purpose: 'return_requested',
            orderId: id,
            itemSummary,
            returnType,
            returnReason: reason,
          });
        }
      } catch (err) { console.error('Return request mail warning:', err.message); }
    }
    return sendJson(res, 200, { ok: true, returnStatus, returnType });
  }
  const returnClaimMatch = path.match(/^\/api\/orders\/(\d+)\/return-claim$/);
  if (returnClaimMatch && method === 'POST') {
    if (!user || user.role !== 'delivery') return fail(res, user ? 403 : 401, 'Delivery Partner access required.');
    const id = Number(returnClaimMatch[1]);
    const order = db.prepare('SELECT id,return_status,return_type,return_partner_id,dest_lat,dest_lng FROM orders WHERE id=?').get(id);
    if (!order) return fail(res, 404, 'Order not found.');
    if (!['RETURN_REQUESTED', 'REPLACEMENT_REQUESTED'].includes(order.return_status)) {
      return fail(res, 409, 'No open reverse-pickup request on this order.');
    }
    if (order.return_partner_id && order.return_partner_id !== user.id) {
      return fail(res, 409, 'Reverse pickup already claimed by another Delivery Partner.');
    }
    db.prepare("UPDATE orders SET return_partner_id=?, return_status='PICKUP_ASSIGNED' WHERE id=?").run(user.id, id);
    recordTrackingEvent({
      orderId: id,
      status: 'PICKUP_ASSIGNED',
      label: `Reverse Pickup Assigned to ${user.name} (${order.return_type})`,
      lat: order.dest_lat,
      lng: order.dest_lng,
      updatedBy: user.name,
    });
    return sendJson(res, 200, { ok: true, returnStatus: 'PICKUP_ASSIGNED' });
  }
  const returnUpdateMatch = path.match(/^\/api\/orders\/(\d+)\/return-update$/);
  if (returnUpdateMatch && method === 'POST') {
    if (!user || !['delivery', 'manager', 'admin'].includes(user.role)) return fail(res, user ? 403 : 401, 'Delivery Partner, Manager, or Admin access required.');
    const id = Number(returnUpdateMatch[1]);
    const order = db.prepare('SELECT id,user_id,return_status,return_type,return_partner_id,dest_lat,dest_lng FROM orders WHERE id=?').get(id);
    if (!order || !order.return_status) return fail(res, 404, 'No active return/replacement request found.');
    if (user.role === 'delivery' && order.return_partner_id && order.return_partner_id !== user.id) {
      return fail(res, 403, 'This reverse pickup is assigned to another Delivery Partner.');
    }
    const body = await readBody(req);
    const nextReturnStatus = text(body.status, 30).toUpperCase();
    const note = text(body.note, 200);
    const allowedMap = {
      RETURN_REQUESTED: ['PICKED_UP'],
      REPLACEMENT_REQUESTED: ['PICKED_UP'],
      PICKUP_ASSIGNED: ['PICKED_UP', 'COMPLETED'],
      PICKED_UP: ['COMPLETED'],
    };
    if (!allowedMap[order.return_status]?.includes(nextReturnStatus)) {
      return fail(res, 409, `Cannot move reverse pickup from ${order.return_status} to ${nextReturnStatus}.`);
    }
    const partnerId = user.role === 'delivery' ? (order.return_partner_id || user.id) : order.return_partner_id;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('UPDATE orders SET return_partner_id=?, return_status=? WHERE id=?').run(partnerId, nextReturnStatus, id);
      if (nextReturnStatus === 'COMPLETED' && order.return_type === 'RETURN') {
        const lines = db.prepare('SELECT product_id,quantity FROM order_items WHERE order_id=?').all(id);
        const restoreStock = db.prepare('UPDATE products SET stock=stock+? WHERE id=?');
        for (const line of lines) restoreStock.run(line.quantity, line.product_id);
      }
      const evLabel = nextReturnStatus === 'PICKED_UP'
        ? `Reverse Pickup Collected by ${user.name}`
        : `${order.return_type === 'REPLACEMENT' ? 'Replacement Handed Over & Completed' : 'Return Collected by Partner — Pending Admin Wallet Refund'}`;
      recordTrackingEvent({ orderId: id, status: nextReturnStatus, label: evLabel, lat: order.dest_lat, lng: order.dest_lng, note, updatedBy: user.name });
      db.exec('COMMIT');

      const smtp = getSmtpConfig();
      if (smtp.configured) {
        try {
          const cust = db.prepare('SELECT name,email FROM users WHERE id=?').get(order.user_id);
          if (cust?.email) {
            await sendOtpEmail({
              to: cust.email,
              recipientName: cust.name || 'Customer',
              purpose: 'return_update',
              orderId: id,
              returnType: order.return_type,
              statusNote: `${evLabel} for order (#${id}).`,
            });
          }
        } catch {}
      }
      return sendJson(res, 200, { ok: true, returnStatus: nextReturnStatus });
    } catch (err) { db.exec('ROLLBACK'); throw err; }
  }
  const cancelOrderMatch = path.match(/^\/api\/orders\/(\d+)\/cancel$/);
  if (cancelOrderMatch && method === 'POST') {
    if (!user) return fail(res, 401, 'Sign in to cancel an order.');
    const id = Number(cancelOrderMatch[1]);
    const order = db.prepare('SELECT id,user_id,status,coins_used,wallet_used FROM orders WHERE id=?').get(id);
    if (!order) return fail(res, 404, 'Order not found.');
    if (order.user_id !== user.id && !['manager', 'admin'].includes(user.role)) return fail(res, 403, 'You can only cancel your own orders.');
    if (!['CONFIRMED', 'PACKED'].includes(order.status)) return fail(res, 409, `Order in ${order.status} state can no longer be cancelled.`);
    db.exec('BEGIN IMMEDIATE');
    try {
      const lines = db.prepare('SELECT product_id,quantity FROM order_items WHERE order_id=?').all(id);
      const restoreStock = db.prepare('UPDATE products SET stock=stock+? WHERE id=?');
      for (const line of lines) restoreStock.run(line.quantity, line.product_id);
      db.prepare("UPDATE orders SET status='CANCELLED' WHERE id=?").run(id);
      db.prepare('UPDATE users SET super_coins=MAX(0, super_coins - 25 + COALESCE(?, 0)) WHERE id=?').run(Number(order.coins_used || 0), order.user_id);
      if (Number(order.wallet_used || 0) > 0) {
        creditOrDebitUserWallet({ userId: order.user_id, orderId: id, type: 'CREDIT', amount: Number(order.wallet_used), reason: `Cancelled Order #${id} — Wallet refund`, createdBy: user.name });
      }
      recordTrackingEvent({ orderId: id, status: 'CANCELLED', label: 'Order Cancelled · Stock & Wallet Adjusted', updatedBy: user.name });
      db.exec('COMMIT');
      const uRow = db.prepare('SELECT super_coins, wallet_balance FROM users WHERE id=?').get(user.id);
      return sendJson(res, 200, { ok: true, superCoins: Number(uRow?.super_coins ?? 0), walletBalance: Number(uRow?.wallet_balance ?? 0) });
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  const paymentVerifyMatch = path.match(/^\/api\/orders\/(\d+)\/payment-status$/);
  if (paymentVerifyMatch && method === 'PATCH') {
    if (!user || !['manager', 'admin'].includes(user.role)) return fail(res, user ? 403 : 401, 'Manager or Admin access is required.');
    const id = Number(paymentVerifyMatch[1]);
    const body = await readBody(req);
    const nextPayStatus = text(body.paymentStatus, 32).toUpperCase();
    if (!['PAID', 'PENDING_VERIFICATION', 'FAILED'].includes(nextPayStatus)) {
      return fail(res, 400, 'Choose PAID, PENDING_VERIFICATION, or FAILED.');
    }
    const order = db.prepare('SELECT id,status,payment_method,payment_ref FROM orders WHERE id=?').get(id);
    if (!order) return fail(res, 404, 'Order not found.');
    db.prepare('UPDATE orders SET payment_status=? WHERE id=?').run(nextPayStatus, id);
    recordTrackingEvent({
      orderId: id,
      status: order.status,
      label: nextPayStatus === 'PAID'
        ? `Payment Verified (${order.payment_method}${order.payment_ref ? ` · ${order.payment_ref}` : ''})`
        : nextPayStatus === 'FAILED' ? 'Payment Verification Failed / Unpaid' : 'Payment Marked Pending Verification',
      updatedBy: user.name,
    });
    return sendJson(res, 200, { ok: true, paymentStatus: nextPayStatus });
  }
  const fulfillMatch = path.match(/^\/api\/orders\/(\d+)\/fulfillment$/);
  if (fulfillMatch && method === 'PATCH') {
    if (!user || !['manager', 'admin'].includes(user.role)) return fail(res, user ? 403 : 401, 'Manager or Admin access is required.');
    const id = Number(fulfillMatch[1]);
    const body = await readBody(req);
    const externalRef = text(body.externalRef ?? body.external_ref, 120);
    const trackingUrl = text(body.trackingUrl ?? body.tracking_url, 500);
    if (!validHttpUrl(trackingUrl)) return fail(res, 400, 'Tracking link must start with http:// or https://.');
    const result = db.prepare('UPDATE orders SET external_ref=?, tracking_url=? WHERE id=?').run(externalRef, trackingUrl, id);
    return result.changes ? sendJson(res, 200, { ok: true }) : fail(res, 404, 'Order not found.');
  }
  const statusMatch = path.match(/^\/api\/orders\/(\d+)\/status$/);
  if (statusMatch && method === 'PATCH') {
    if (!user || !['manager', 'admin'].includes(user.role)) return fail(res, user ? 403 : 401, 'Manager access is required to update order status.');
    const body = await readBody(req); const status = text(body.status, 30).toUpperCase();
    if (!['CONFIRMED', 'PACKED', 'SHIPPED', 'DELIVERED', 'CANCELLED'].includes(status)) return fail(res, 400, 'Unsupported order status.');
    const id = Number(statusMatch[1]);
    const order = db.prepare('SELECT id,user_id,status,coins_used,wallet_used FROM orders WHERE id=?').get(id);
    if (!order) return fail(res, 404, 'Order not found.');
    const transitions = { CONFIRMED: ['PACKED', 'CANCELLED'], PACKED: ['SHIPPED', 'CANCELLED'], SHIPPED: ['DELIVERED'], DELIVERED: [], CANCELLED: [] };
    if (!transitions[order.status]?.includes(status)) return fail(res, 409, `An order cannot move from ${order.status} to ${status}.`);
    db.exec('BEGIN IMMEDIATE');
    try {
      if (status === 'CANCELLED') {
        const lines = db.prepare('SELECT product_id,quantity FROM order_items WHERE order_id=?').all(id);
        const restoreStock = db.prepare('UPDATE products SET stock=stock+? WHERE id=?');
        for (const line of lines) restoreStock.run(line.quantity, line.product_id);
        db.prepare('UPDATE users SET super_coins=MAX(0, super_coins - 25 + COALESCE(?, 0)) WHERE id=?').run(Number(order.coins_used || 0), order.user_id);
        if (Number(order.wallet_used || 0) > 0) {
          creditOrDebitUserWallet({ userId: order.user_id, orderId: id, type: 'CREDIT', amount: Number(order.wallet_used), reason: `Order #${id} cancelled — Wallet refund`, createdBy: user.name });
        }
      }
      const nowIso = new Date().toISOString();
      db.prepare('UPDATE orders SET status=? WHERE id=?').run(status, id);
      if (status === 'PACKED') {
        db.prepare("UPDATE orders SET dp_location_label='Packed & Ready at Hub', dp_eta_mins=30, dp_updated_at=? WHERE id=?").run(nowIso, id);
        recordTrackingEvent({ orderId: id, status, label: 'Packed & Ready at Hub', etaMins: 30, updatedBy: user.name });
      } else if (status === 'SHIPPED') {
        db.prepare("UPDATE orders SET dp_lat=COALESCE(dp_lat,dest_lat), dp_lng=COALESCE(dp_lng,dest_lng), dp_location_label='Out for Delivery · In Transit', dp_eta_mins=18, dp_updated_at=? WHERE id=?").run(nowIso, id);
        recordTrackingEvent({ orderId: id, status, label: 'Out for Delivery · In Transit', etaMins: 18, updatedBy: user.name });
      } else if (status === 'DELIVERED') {
        db.prepare("UPDATE orders SET dp_lat=dest_lat, dp_lng=dest_lng, dp_location_label='Delivered at Customer Doorstep', dp_eta_mins=0, dp_updated_at=?, delivered_at=? WHERE id=?").run(nowIso, nowIso, id);
        recordTrackingEvent({ orderId: id, status, label: 'Delivered at Customer Doorstep', etaMins: 0, updatedBy: user.name });
      } else if (status === 'CANCELLED') {
        recordTrackingEvent({ orderId: id, status, label: 'Order Cancelled', updatedBy: user.name });
      }
      db.exec('COMMIT');
      return sendJson(res, 200, { ok: true });
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  if (path === '/api/dashboard' && method === 'GET') {
    if (!user || !['seller', 'manager', 'admin', 'delivery'].includes(user.role)) return fail(res, user ? 403 : 401, 'Staff access is required.');
    if (user.role === 'delivery') {
      const assigned = db.prepare("SELECT COUNT(*) AS count FROM orders WHERE delivery_partner_id=? AND status IN ('CONFIRMED','PACKED','SHIPPED')").get(user.id).count;
      const delivered = db.prepare("SELECT COUNT(*) AS count FROM orders WHERE delivery_partner_id=? AND status='DELIVERED'").get(user.id).count;
      const pool = db.prepare("SELECT COUNT(*) AS count FROM orders WHERE status IN ('CONFIRMED','PACKED') AND delivery_partner_id IS NULL").get().count;
      const reversePickups = db.prepare("SELECT COUNT(*) AS count FROM orders WHERE return_status IN ('RETURN_REQUESTED','REPLACEMENT_REQUESTED','PICKUP_ASSIGNED','PICKED_UP') AND (return_partner_id IS NULL OR return_partner_id=?)").get(user.id).count;
      const cod = db.prepare("SELECT COALESCE(SUM(total),0) AS amt FROM orders WHERE delivery_partner_id=? AND payment_method='COD' AND status IN ('CONFIRMED','PACKED','SHIPPED')").get(user.id).amt;
      return sendJson(res, 200, { role: 'delivery', assigned: Number(assigned), delivered: Number(delivered), pool: Number(pool), reversePickups: Number(reversePickups), codToCollect: Number(cod) });
    }
    const productSql = user.role === 'seller' ? 'SELECT COUNT(*) AS count FROM products WHERE seller_id=? AND is_active=1' : 'SELECT COUNT(*) AS count FROM products WHERE is_active=1';
    const productCount = user.role === 'seller' ? db.prepare(productSql).get(user.id).count : db.prepare(productSql).get().count;
    const pendingProducts = user.role === 'seller'
      ? Number(db.prepare("SELECT COUNT(*) AS count FROM products WHERE seller_id=? AND COALESCE(approval_status,'APPROVED')='PENDING'").get(user.id).count)
      : Number(db.prepare("SELECT COUNT(*) AS count FROM products WHERE COALESCE(approval_status,'APPROVED')='PENDING'").get().count);
    const orders = user.role === 'seller'
      ? db.prepare(`SELECT COUNT(DISTINCT o.id) AS count,COALESCE(SUM(i.price*i.quantity),0) AS sales FROM orders o JOIN order_items i ON i.order_id=o.id JOIN products p ON p.id=i.product_id WHERE p.seller_id=? AND o.status!='CANCELLED'`).get(user.id)
      : db.prepare("SELECT COUNT(*) AS count,COALESCE(SUM(total),0) AS sales FROM orders WHERE status!='CANCELLED'").get();
    const customers = user.role === 'admin' ? db.prepare("SELECT COUNT(*) AS count FROM users WHERE role='customer'").get().count : null;
    const openTickets = ['admin', 'manager'].includes(user.role)
      ? db.prepare("SELECT COUNT(*) AS count FROM support_tickets WHERE status!='RESOLVED'").get().count
      : 0;
    return sendJson(res, 200, { role: user.role, products: productCount, pendingProducts, orders: Number(orders.count), sales: Number(orders.sales), customers, openTickets: Number(openTickets) });
  }
  if (path === '/api/users' && method === 'GET') {
    if (!user || user.role !== 'admin') return fail(res, user ? 403 : 401, 'Admin access is required.');
    const users = db.prepare('SELECT id,name,email,role,phone,is_active,created_at FROM users ORDER BY created_at DESC LIMIT 500').all();
    return sendJson(res, 200, { users: users.map(u => ({ ...u, is_active: Boolean(u.is_active) })) });
  }
  const userRoleMatch = path.match(/^\/api\/users\/(\d+)\/role$/);
  if (userRoleMatch && method === 'PATCH') {
    if (!user || user.role !== 'admin') return fail(res, user ? 403 : 401, 'Admin access is required.');
    const id = Number(userRoleMatch[1]); const body = await readBody(req); const role = text(body.role, 30).toLowerCase();
    if (!['customer', 'seller', 'manager', 'admin', 'delivery'].includes(role)) return fail(res, 400, 'Choose customer, seller, manager, delivery or admin as the account role.');
    if (id === user.id) return fail(res, 400, 'You cannot change your own admin role.');
    const result = db.prepare('UPDATE users SET role=? WHERE id=?').run(role, id);
    return result.changes ? sendJson(res, 200, { ok: true }) : fail(res, 404, 'Account not found.');
  }
  if (path === '/api/my-products' && method === 'GET') {
    if (!user || !['seller', 'manager', 'admin'].includes(user.role)) return fail(res, user ? 403 : 401, 'Seller or staff access is required.');
    const rows = user.role === 'seller'
      ? db.prepare('SELECT id,title,brand,description,price,mrp,category,rating,reviews,stock,image,images_json,badge,model3d,colors_json,specs_json,highlights_json,assured,is_instant,instant_mins,requires_rx,flipkart_url,delivery_charge,approval_status,review_note,is_active,seller_id FROM products WHERE seller_id=? ORDER BY created_at DESC, id DESC').all(user.id)
      : db.prepare('SELECT id,title,brand,description,price,mrp,category,rating,reviews,stock,image,images_json,badge,model3d,colors_json,specs_json,highlights_json,assured,is_instant,instant_mins,requires_rx,flipkart_url,delivery_charge,approval_status,review_note,is_active,seller_id FROM products ORDER BY created_at DESC, id DESC').all();
    return sendJson(res, 200, { products: rows.map(productRow) });
  }

  const productMatch = path.match(/^\/api\/products\/(\d+)$/);
  const productVisibilityMatch = path.match(/^\/api\/products\/(\d+)\/visibility$/);
  if (productVisibilityMatch && method === 'PATCH') {
    if (!user || !['seller', 'manager', 'admin'].includes(user.role)) return fail(res, user ? 403 : 401, 'Seller or staff access is required.');
    const id = Number(productVisibilityMatch[1]); const product = db.prepare("SELECT seller_id, COALESCE(approval_status,'APPROVED') AS approval_status FROM products WHERE id=?").get(id);
    if (!product) return fail(res, 404, 'Product not found.');
    if (!canManageAnyProduct(user) && product.seller_id !== user.id) return fail(res, 403, 'You can only manage your own products.');
    const body = await readBody(req); const active = body.active === true ? 1 : body.active === false ? 0 : null;
    if (active === null) return fail(res, 400, 'Choose whether this product should be active.');
    if (!canManageAnyProduct(user) && active === 1 && product.approval_status !== 'APPROVED') {
      return fail(res, 403, 'Admin approval is required before this product can be listed live.');
    }
    if (canManageAnyProduct(user) && active === 1) {
      db.prepare("UPDATE products SET is_active=1, approval_status='APPROVED', review_note='' WHERE id=?").run(id);
    } else {
      db.prepare('UPDATE products SET is_active=? WHERE id=?').run(active, id);
    }
    return sendJson(res, 200, { ok: true });
  }
  if ((path === '/api/products' && method === 'POST') || (productMatch && ['PUT', 'DELETE'].includes(method))) {
    if (!user || !['seller', 'manager', 'admin'].includes(user.role)) return fail(res, user ? 403 : 401, 'Seller or staff access is required.');
    if (method === 'DELETE') {
      const id = Number(productMatch[1]); const product = db.prepare('SELECT seller_id FROM products WHERE id=?').get(id);
      if (!product) return fail(res, 404, 'Product not found.');
      if (!canManageAnyProduct(user) && product.seller_id !== user.id) return fail(res, 403, 'You can only manage your own products.');
      db.prepare('UPDATE products SET is_active=0 WHERE id=?').run(id); return sendJson(res, 200, { ok: true });
    }
    const body = await readBody(req); const p = productFields(body);
    if (!validProduct(p)) return fail(res, 400, 'Check the product details, price, stock and image URL.');
    if (method === 'POST') {
      let owner = user.id;
      if (canManageAnyProduct(user)) {
        const reqSellerId = Number(body.sellerId);
        if (Number.isInteger(reqSellerId) && reqSellerId > 0) {
          const validSeller = db.prepare("SELECT id FROM users WHERE id=? AND role IN ('seller','admin','manager')").get(reqSellerId);
          if (!validSeller) return fail(res, 400, 'Choose a valid seller account.');
          owner = validSeller.id;
        } else {
          owner = null; // platform-owned product
        }
      }
      if (!canManageAnyProduct(user) && user.role === 'seller' && user.allowed_category && p.category !== user.allowed_category) {
        return fail(res, 403, `Your seller account is restricted to "${user.allowed_category}" products only.`);
      }
      const isSellerSubmission = user.role === 'seller';
      const initialActive = isSellerSubmission ? 0 : 1;
      const initialApproval = isSellerSubmission ? 'PENDING' : 'APPROVED';
      const dcVal = p.delivery_charge === null ? null : Math.round(p.delivery_charge);
      const imagesJson = JSON.stringify(p.images);
      const result = db.prepare(`INSERT INTO products(seller_id,title,brand,description,price,mrp,category,stock,image,images_json,variants_json,badge,model3d,assured,is_instant,instant_mins,requires_rx,flipkart_url,delivery_charge,is_active,approval_status,review_note)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(owner, p.title, p.brand, p.description, p.price, p.mrp, p.category, p.stock, p.image, imagesJson, JSON.stringify(p.variants), p.badge, p.model3d, p.assured, p.is_instant, p.instant_mins, p.requires_rx, p.flipkart_url, dcVal, initialActive, initialApproval, '');
      if (isSellerSubmission) {
        notifyRoles(['admin', 'manager'], {
          type: 'PRODUCT',
          title: `⏳ Seller Product Pending Approval`,
          message: `${user.name} submitted "${p.title}" (₹${p.price}) for Admin review.`,
          linkTab: 'products',
        });
      }
      return sendJson(res, 201, { id: result.lastInsertRowid, approvalStatus: initialApproval });
    }
    const id = Number(productMatch[1]); const existing = db.prepare("SELECT seller_id,category,price,stock,is_active,COALESCE(approval_status,'APPROVED') AS approval_status,review_note FROM products WHERE id=?").get(id);
    if (!existing) return fail(res, 404, 'Product not found.');
    if (!canManageAnyProduct(user) && existing.seller_id !== user.id) return fail(res, 403, 'You can only manage your own products.');
    if (!canManageAnyProduct(user) && user.role === 'seller' && user.allowed_category && (existing.category !== user.allowed_category || p.category !== user.allowed_category)) {
      return fail(res, 403, `Your seller account is restricted to "${user.allowed_category}" products only.`);
    }
    let nextSellerId = existing.seller_id;
    let nextApproval = existing.approval_status;
    let nextActive = existing.is_active;
    let nextNote = existing.review_note || '';
    if (canManageAnyProduct(user)) {
      if (body.sellerId !== undefined) nextSellerId = Number(body.sellerId) > 0 ? Number(body.sellerId) : null;
      if (body.approve === true) {
        nextApproval = 'APPROVED';
        nextActive = 1;
        nextNote = '';
      }
    } else {
      // Seller edits require Admin re-approval before going live
      nextApproval = 'PENDING';
      nextActive = 0;
      nextNote = '';
    }
    const dcVal = p.delivery_charge === null ? null : Math.round(p.delivery_charge);
    const imagesJson = JSON.stringify(p.images);
    db.prepare(`UPDATE products SET seller_id=?,title=?,brand=?,description=?,price=?,mrp=?,category=?,stock=?,image=?,images_json=?,variants_json=?,badge=?,model3d=?,assured=?,is_instant=?,instant_mins=?,requires_rx=?,flipkart_url=?,delivery_charge=?,is_active=?,approval_status=?,review_note=? WHERE id=?`)
      .run(nextSellerId, p.title, p.brand, p.description, p.price, p.mrp, p.category, p.stock, p.image, imagesJson, JSON.stringify(p.variants), p.badge, p.model3d, p.assured, p.is_instant, p.instant_mins, p.requires_rx, p.flipkart_url, dcVal, nextActive, nextApproval, nextNote, id);
    if (nextActive && nextApproval === 'APPROVED') {
      if (p.price < Number(existing.price)) {
        const watchers = db.prepare('SELECT user_id FROM wishlists WHERE product_id=? AND saved_price > ?').all(id, p.price).map(w => w.user_id);
        if (watchers.length) {
          notifyUsers(watchers, { type: 'WISHLIST', title: `💸 Price Drop Alert: ${p.title}`, message: `Dropped from ₹${existing.price} to ₹${p.price}!`, linkTab: 'overview' });
          db.prepare('UPDATE wishlists SET saved_price=? WHERE product_id=?').run(p.price, id);
        }
      }
      if (Number(existing.stock) <= 0 && p.stock > 0) {
        const watchers = db.prepare('SELECT user_id FROM wishlists WHERE product_id=?').all(id).map(w => w.user_id);
        if (watchers.length) notifyUsers(watchers, { type: 'WISHLIST', title: `📦 Back in Stock: ${p.title}`, message: 'Your wishlisted item is back in stock!', linkTab: 'overview' });
      }
    }
    return sendJson(res, 200, { ok: true, approvalStatus: nextApproval });
  }
  return fail(res, 404, 'API route not found.');
}

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.webmanifest': 'application/manifest+json; charset=utf-8', '.json': 'application/json; charset=utf-8' };
const server = http.createServer(async (req, res) => {
  try {
    let url;
    try {
      url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    } catch {
      return fail(res, 400, 'Invalid request URL.');
    }
    if ((url.pathname === '/healthz' || url.pathname === '/health') && ['GET', 'HEAD'].includes(req.method)) {
      db.prepare('SELECT 1').get();
      if (req.method === 'HEAD') { res.writeHead(200); return res.end(); }
      return sendJson(res, 200, { ok: true, status: 'up', uptime: Math.round(process.uptime()) });
    }
    if (url.pathname.startsWith('/api/')) {
      await api(req, res, url);
      if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && res.statusCode < 400 && url.pathname !== '/api/admin/cloud-sync') {
        scheduleDbSync(1000);
      }
      return;
    }
    if (!['GET', 'HEAD'].includes(req.method)) return fail(res, 405, 'Method not allowed.');
    let requested;
    try {
      requested = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1));
    } catch {
      return fail(res, 400, 'Malformed URL path.');
    }
    if (url.pathname === '/admin' || url.pathname === '/admin/') requested = 'admin.html';
    if (url.pathname === '/favicon.ico') requested = 'icon-192.png';
    const file = normalize(join(PUBLIC, requested));
    if (!file.startsWith(PUBLIC_PREFIX) || !existsSync(file) || !statSync(file).isFile()) return fail(res, 404, 'Page not found.');
    res.writeHead(200, {
      'Content-Type': MIME[extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      ...SECURITY_HEADERS,
    });
    if (req.method === 'HEAD') return res.end();
    const stream = createReadStream(file);
    stream.on('error', (err) => {
      console.error('Static read stream error:', err.message);
      if (!res.headersSent) fail(res, 500, 'Could not read requested file.');
      else res.destroy();
    });
    req.on('close', () => stream.destroy());
    stream.pipe(res);
  } catch (err) {
    console.error(err);
    if (!res.headersSent) fail(res, err.status || 500, err.status ? err.message : 'Something went wrong.');
    else res.destroy();
  }
});

// Prevent 502 Bad Gateway behind Render / Cloudflare / AWS reverse proxies
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;
server.requestTimeout = 30000;

const port = Number(process.env.PORT) || 3000;
const host = process.env.HOST || '0.0.0.0';
server.listen(port, host, () => {
  console.log(`SHOPNEX running at http://localhost:${port}`);
  console.log(`SQLite DB path: ${DB_PATH}`);
  if (cloudSyncEnabled()) {
    console.log(`Cloud Sync enabled: ${CLOUD_REPO}/${CLOUD_PATH} (${cloudRestored ? 'restored on boot' : 'initial sync queued'})`);
    if (!cloudRestored) scheduleDbSync(500);
  }
  if (host === '0.0.0.0') {
    const nets = networkInterfaces();
    for (const list of Object.values(nets)) {
      for (const info of list || []) {
        if (info.family === 'IPv4' && !info.internal) {
          console.log(`Phone / LAN URL: http://${info.address}:${port}`);
        }
      }
    }
  }
});

let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  const forceExit = setTimeout(() => {
    try { db.close(); } catch {}
    process.exit(0);
  }, 8000);
  forceExit.unref();
  try { await flushDbSync(); } catch (err) { console.warn('Shutdown cloud sync warning:', err.message); }
  server.close(() => {
    try { db.close(); } catch {}
    process.exit(0);
  });
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled Promise Rejection:', reason);
});
process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err);
});

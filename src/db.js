// Stores each installed shop: its Shopify access token and its settings (courier keys included).
// Everything is encrypted with ENCRYPTION_KEY before it is saved.
// DATABASE_URL set -> Postgres (e.g. free Neon). Not set -> a local JSON file (for testing only).
import crypto from 'node:crypto';
import fs from 'node:fs';
import { base } from './config.js';

const key = crypto.createHash('sha256').update(base.encryptionKey || 'missing-key').digest();

function encrypt(obj) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), data].map((b) => b.toString('base64')).join('.');
}

function decrypt(text) {
  const [iv, tag, data] = text.split('.').map((s) => Buffer.from(s, 'base64'));
  const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
  d.setAuthTag(tag);
  return JSON.parse(Buffer.concat([d.update(data), d.final()]).toString('utf8'));
}

let pool = null;
const FILE = process.env.DATA_FILE || './shops.json';

export async function initDb() {
  if (!base.encryptionKey) console.warn('WARNING: ENCRYPTION_KEY is not set. Set a long random value on Render.');
  if (!base.databaseUrl) {
    console.warn(`No DATABASE_URL: saving shops to ${FILE} (testing only, lost on Render restart).`);
    return;
  }
  const { default: pg } = await import('pg');
  pool = new pg.Pool({ connectionString: base.databaseUrl, ssl: /localhost|127\.0\.0\.1/.test(base.databaseUrl) ? false : { rejectUnauthorized: false }, max: 3 });
  await pool.query(`CREATE TABLE IF NOT EXISTS shops (
    shop TEXT PRIMARY KEY,
    data TEXT NOT NULL,
    active BOOLEAN NOT NULL DEFAULT TRUE,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS reviews (
    id SERIAL PRIMARY KEY,
    shop TEXT NOT NULL,
    product_id TEXT NOT NULL,
    product_title TEXT NOT NULL DEFAULT '',
    product_handle TEXT NOT NULL DEFAULT '',
    name TEXT NOT NULL,
    rating INT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    body TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await pool.query('CREATE INDEX IF NOT EXISTS reviews_shop_product ON reviews (shop, product_id)');
  await pool.query(`ALTER TABLE reviews ADD COLUMN IF NOT EXISTS photos TEXT NOT NULL DEFAULT '[]'`);
  await pool.query('ALTER TABLE reviews ADD COLUMN IF NOT EXISTS verified BOOLEAN NOT NULL DEFAULT FALSE');
  await pool.query(`ALTER TABLE reviews ADD COLUMN IF NOT EXISTS variant TEXT NOT NULL DEFAULT ''`);
  await pool.query(`CREATE TABLE IF NOT EXISTS snapshots (
    shop TEXT NOT NULL,
    key TEXT NOT NULL,
    data TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (shop, key)
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS payments (
    shop TEXT NOT NULL,
    tracking TEXT NOT NULL,
    data TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (shop, tracking)
  )`);
}

const readFile = () => { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return {}; } };
const writeFile = (all) => fs.writeFileSync(FILE, JSON.stringify(all, null, 1));

// -> { shop, active, accessToken, scope, settings, installedAt } or null
export async function getShop(shop) {
  let row;
  if (pool) row = (await pool.query('SELECT shop, data, active FROM shops WHERE shop=$1', [shop])).rows[0];
  else row = readFile()[shop];
  if (!row) return null;
  return { shop, active: row.active, ...decrypt(row.data) };
}

export async function saveShop(shop, data, active = true) {
  const enc = encrypt(data);
  if (pool) {
    await pool.query(
      `INSERT INTO shops (shop, data, active, updated_at) VALUES ($1,$2,$3,NOW())
       ON CONFLICT (shop) DO UPDATE SET data=$2, active=$3, updated_at=NOW()`,
      [shop, enc, active]
    );
  } else {
    const all = readFile();
    all[shop] = { data: enc, active };
    writeFile(all);
  }
}

export async function listActiveShops() {
  if (pool) return (await pool.query('SELECT shop FROM shops WHERE active ORDER BY shop')).rows.map((r) => r.shop);
  return Object.entries(readFile()).filter(([, r]) => r.active).map(([s]) => s);
}

// Uninstall: forget the token, keep settings (in case they reinstall). shop/redact deletes everything.
export async function deactivateShop(shop) {
  const s = await getShop(shop);
  if (!s) return;
  const { shop: _s, active: _a, ...data } = s;
  await saveShop(shop, { ...data, accessToken: '' }, false);
}

export async function deleteShop(shop) {
  if (pool) await pool.query('DELETE FROM shops WHERE shop=$1', [shop]);
  else { const all = readFile(); delete all[shop]; writeFile(all); }
  await deleteShopReviews(shop);
  await deleteSnapshots(shop);
  await deleteShopPayments(shop);
}

// ---------- Product reviews (not encrypted: they are public on the store anyway) ----------
const RFILE = process.env.REVIEWS_FILE || './reviews.json';
const readR = () => { try { return JSON.parse(fs.readFileSync(RFILE, 'utf8')); } catch { return { next: 1, list: [] }; } };
const writeR = (d) => fs.writeFileSync(RFILE, JSON.stringify(d));
const COLS = 'id, product_id AS "productId", product_title AS "productTitle", product_handle AS "productHandle", name, rating, title, body, status, created_at AS "createdAt", photos, verified, variant';
// photos: [{ id, url }] (Shopify Files). Saved as JSON text.
const strip = ({ shop: _s, ...r }) => ({
  ...r,
  photos: Array.isArray(r.photos) ? r.photos : (() => { try { return JSON.parse(r.photos || '[]'); } catch { return []; } })(),
  verified: Boolean(r.verified), variant: r.variant || '',
});

export async function addReview(shop, r) {
  if (pool) {
    return (await pool.query(
      `INSERT INTO reviews (shop, product_id, product_title, product_handle, name, rating, title, body, status, created_at, photos, verified, variant)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,COALESCE($10::timestamptz, NOW()),$11,$12,$13) RETURNING ${COLS}`,
      [shop, r.productId, r.productTitle, r.productHandle, r.name, r.rating, r.title, r.body, r.status, r.createdAt || null,
        JSON.stringify(r.photos || []), Boolean(r.verified), r.variant || '']
    )).rows.map(strip)[0];
  }
  const d = readR();
  const row = { id: d.next++, shop, photos: [], verified: false, variant: '', ...r, createdAt: r.createdAt || new Date().toISOString() };
  d.list.push(row); writeR(d);
  return strip(row);
}

// status: 'pending' | 'published' | 'hidden' | '' (all). Newest first.
// q = search text (product, name, title, review). withTotal -> { rows, total } for paging.
export async function listReviews(shop, { status = '', productId = '', q = '', rating = 0, limit = 500, offset = 0, withTotal = false } = {}) {
  if (pool) {
    const where = ['shop=$1']; const args = [shop];
    if (status) { args.push(status); where.push(`status=$${args.length}`); }
    if (productId) { args.push(productId); where.push(`product_id=$${args.length}`); }
    if (rating) { args.push(rating); where.push(`rating=$${args.length}`); }
    if (q) { args.push(`%${q.replace(/[\\%_]/g, (c) => '\\' + c)}%`); where.push(`(product_title ILIKE $${args.length} OR name ILIKE $${args.length} OR title ILIKE $${args.length} OR body ILIKE $${args.length})`); }
    const w = where.join(' AND ');
    const rows = (await pool.query(`SELECT ${COLS} FROM reviews WHERE ${w} ORDER BY created_at DESC, id DESC LIMIT $${args.length + 1} OFFSET $${args.length + 2}`, [...args, limit, offset])).rows.map(strip);
    if (!withTotal) return rows;
    const total = (await pool.query(`SELECT COUNT(*)::int AS n FROM reviews WHERE ${w}`, args)).rows[0].n;
    return { rows, total };
  }
  const ql = q.toLowerCase();
  const all = readR().list.filter((r) => r.shop === shop && (!status || r.status === status) && (!productId || r.productId === productId)
    && (!rating || Number(r.rating) === rating) && (!ql || [r.productTitle, r.name, r.title, r.body].join(' ').toLowerCase().includes(ql)))
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || b.id - a.id);
  const rows = all.slice(offset, offset + limit).map(strip);
  return withTotal ? { rows, total: all.length } : rows;
}

export async function countReviews(shop) {
  const out = { pending: 0, published: 0, hidden: 0 };
  if (pool) {
    for (const r of (await pool.query('SELECT status, COUNT(*)::int AS n FROM reviews WHERE shop=$1 GROUP BY status', [shop])).rows) out[r.status] = r.n;
  } else for (const r of readR().list) if (r.shop === shop) out[r.status] = (out[r.status] || 0) + 1;
  return out;
}

export async function getReview(shop, id) {
  if (pool) return (await pool.query(`SELECT ${COLS} FROM reviews WHERE shop=$1 AND id=$2`, [shop, id])).rows.map(strip)[0] || null;
  const r = readR().list.find((x) => x.shop === shop && x.id === id);
  return r ? strip(r) : null;
}

// Change photos and/or verified of one review
export async function updateReview(shop, id, f) {
  if (pool) {
    if ('photos' in f) await pool.query('UPDATE reviews SET photos=$3 WHERE shop=$1 AND id=$2', [shop, id, JSON.stringify(f.photos)]);
    if ('verified' in f) await pool.query('UPDATE reviews SET verified=$3 WHERE shop=$1 AND id=$2', [shop, id, Boolean(f.verified)]);
    return;
  }
  const d = readR(); const r = d.list.find((x) => x.shop === shop && x.id === id);
  if (r) { if ('photos' in f) r.photos = f.photos; if ('verified' in f) r.verified = Boolean(f.verified); }
  writeR(d);
}

export async function setReviewStatus(shop, id, status) {
  if (pool) { await pool.query('UPDATE reviews SET status=$3 WHERE shop=$1 AND id=$2', [shop, id, status]); return; }
  const d = readR(); const r = d.list.find((x) => x.shop === shop && x.id === id); if (r) r.status = status; writeR(d);
}

export async function deleteReview(shop, id) {
  if (pool) { await pool.query('DELETE FROM reviews WHERE shop=$1 AND id=$2', [shop, id]); return; }
  const d = readR(); d.list = d.list.filter((x) => !(x.shop === shop && x.id === id)); writeR(d);
}

export async function deleteShopReviews(shop) {
  if (pool) { await pool.query('DELETE FROM reviews WHERE shop=$1', [shop]); return; }
  const d = readR(); d.list = d.list.filter((x) => x.shop !== shop); writeR(d);
}

// ---------- Saved reports (so pages open instantly; refreshed in the background) ----------
const SFILE = process.env.SNAPSHOT_FILE || './snapshots.json';
export async function getSnapshot(shop, key) {
  if (pool) {
    const r = (await pool.query('SELECT data, updated_at FROM snapshots WHERE shop=$1 AND key=$2', [shop, key])).rows[0];
    return r ? { data: decrypt(r.data), at: new Date(r.updated_at).getTime() } : null;
  }
  try { const r = JSON.parse(fs.readFileSync(SFILE, 'utf8'))[`${shop}|${key}`]; return r ? { data: decrypt(r.data), at: r.at } : null; } catch { return null; }
}

export async function saveSnapshot(shop, key, data) {
  const enc = encrypt(data);
  if (pool) {
    await pool.query(`INSERT INTO snapshots (shop, key, data, updated_at) VALUES ($1,$2,$3,NOW())
      ON CONFLICT (shop, key) DO UPDATE SET data=$3, updated_at=NOW()`, [shop, key, enc]);
    return;
  }
  let all = {};
  try { all = JSON.parse(fs.readFileSync(SFILE, 'utf8')); } catch { /* new file */ }
  all[`${shop}|${key}`] = { data: enc, at: Date.now() };
  fs.writeFileSync(SFILE, JSON.stringify(all));
}

// keep: snapshot keys to leave alone (e.g. saved shipper advice when only ads reports are cleared)
export async function deleteSnapshots(shop, keep = []) {
  if (pool) { await pool.query('DELETE FROM snapshots WHERE shop=$1 AND NOT (key = ANY($2))', [shop, keep]); return; }
  try { const all = JSON.parse(fs.readFileSync(SFILE, 'utf8')); for (const k of Object.keys(all)) if (k.startsWith(shop + '|') && !keep.includes(k.slice(shop.length + 1))) delete all[k]; fs.writeFileSync(SFILE, JSON.stringify(all)); } catch { /* none */ }
}

// ---------- Courier payments: one row per parcel (tracking number) ----------
const PFILE = process.env.PAYMENTS_FILE || './payments.json';
const readP = () => { try { return JSON.parse(fs.readFileSync(PFILE, 'utf8')); } catch { return {}; } };

// -> Map(TRACKING -> row)
export async function getPayments(shop) {
  const out = new Map();
  if (pool) {
    for (const r of (await pool.query('SELECT tracking, data FROM payments WHERE shop=$1', [shop])).rows) {
      try { out.set(r.tracking, JSON.parse(r.data)); } catch { /* skip bad row */ }
    }
    return out;
  }
  for (const [k, v] of Object.entries(readP())) if (k.startsWith(shop + '|')) out.set(k.slice(shop.length + 1), v);
  return out;
}

// rows: [{ tracking, ... }] (tracking already upper case)
export async function savePayments(shop, rowsIn) {
  // Same parcel twice in one save (Postgres refuses that): keep the last one
  const rows = [...new Map(rowsIn.filter((r) => r && r.tracking).map((r) => [r.tracking, r])).values()];
  if (!rows.length) return;
  if (pool) {
    for (let i = 0; i < rows.length; i += 200) {
      const part = rows.slice(i, i + 200);
      const args = [shop];
      const vals = part.map((r) => { args.push(r.tracking, JSON.stringify(r)); return `($1,$${args.length - 1},$${args.length},NOW())`; });
      await pool.query(`INSERT INTO payments (shop, tracking, data, updated_at) VALUES ${vals.join(',')}
        ON CONFLICT (shop, tracking) DO UPDATE SET data=EXCLUDED.data, updated_at=NOW()`, args);
    }
    return;
  }
  const all = readP();
  for (const r of rows) all[`${shop}|${r.tracking}`] = r;
  fs.writeFileSync(PFILE, JSON.stringify(all));
}

export async function deleteShopPayments(shop) {
  if (pool) { await pool.query('DELETE FROM payments WHERE shop=$1', [shop]); return; }
  const all = readP();
  for (const k of Object.keys(all)) if (k.startsWith(shop + '|')) delete all[k];
  fs.writeFileSync(PFILE, JSON.stringify(all));
}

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
}

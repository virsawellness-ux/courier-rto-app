// DEX (Daraz Express) pushes parcel status updates to us (webhook), instead of us asking DEX.
// Each store has its own secret token. DEX sends it in the "api-token" header, so we know which store it is.
// Every update is saved (so the hourly check can use it too) and applied to the Shopify order at once.
import crypto from 'node:crypto';
import { base, current } from './config.js';
import { listActiveShops, getSnapshot, saveSnapshot } from './db.js';

const SNAP = 'dex-status';
const MAX_SAVED = 4000;

// Same token every time for a store (made from ENCRYPTION_KEY + store name), nothing extra to save.
export function dexToken(shop) {
  const secret = base.encryptionKey || base.cronSecret;
  if (!secret || !shop) return '';
  return 'dex_' + crypto.createHmac('sha256', secret).update('dex-webhook|' + shop).digest('base64url').slice(0, 32);
}

const safeEq = (a, b) => {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

let shopsCache = { at: 0, list: [] };
export async function shopForToken(token) {
  token = String(token || '').trim();
  if (!token) return null;
  const find = () => shopsCache.list.find((s) => safeEq(dexToken(s), token)) || null;
  if (Date.now() - shopsCache.at < 5 * 60 * 1000) { const s = find(); if (s) return s; }
  shopsCache = { at: Date.now(), list: await listActiveShops() };
  return find();
}

// Daraz Open Platform "Webhooks" page signs each push with the app's App Secret:
// Authorization = HMAC-SHA256(App Secret, AppKey + body), hex. App key/secret/store are set on Render:
// DARAZ_APP_KEY, DARAZ_APP_SECRET, DARAZ_SHOP (xxx.myshopify.com; may be left empty when only one store uses the app)
export async function shopForDarazSignature(raw, sig) {
  const key = process.env.DARAZ_APP_KEY || ''; const secret = process.env.DARAZ_APP_SECRET || '';
  sig = String(sig || '').trim().toLowerCase();
  if (!key || !secret || !sig) return null;
  const ok = [key + raw, raw].some((msg) => safeEq(crypto.createHmac('sha256', secret).update(msg).digest('hex'), sig));
  if (!ok) return null;
  if (process.env.DARAZ_SHOP) return process.env.DARAZ_SHOP.trim();
  const shops = await listActiveShops();
  return shops.length === 1 ? shops[0] : null;
}

// Pull the useful fields out of one DEX payload
export function readDexPayload(p) {
  if (typeof p === 'string') { try { p = JSON.parse(p); } catch { return null; } }
  if (!p || typeof p !== 'object') return null;
  // Some systems wrap the update: { data: {...} } or { data: "{...}" }
  if (!p.trackingNumber && !p.status && p.data) return readDexPayload(p.data);
  let props = p.properties;
  if (typeof props === 'string') { try { props = JSON.parse(props); } catch { props = {}; } }
  props = props && typeof props === 'object' ? props : {};
  const s = (v, max = 100) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
  const tracking = s(p.trackingNumber || props.originalTrackingNumber).toUpperCase();
  const status = s(p.status);
  if (!tracking || !status) return null;
  const t = Number(p.processTime);
  return {
    tracking,
    original: s(props.originalTrackingNumber).toUpperCase(),
    orderId: s(p.externalOrderId).replace(/^#/, ''),
    packageCode: s(p.packageCode),
    status,
    location: s(p.location),
    at: Number.isFinite(t) && t > 0 ? new Date(t).toISOString() : new Date().toISOString(),
    receivedAt: new Date().toISOString(),
  };
}

// ---------- Saved statuses (one per tracking number, per store) ----------
const memo = new Map(); // shop -> { map: Map(TRACKING -> entry), last, count }
const chains = new Map(); // shop -> promise (one save at a time per store)

async function load(shop) {
  if (memo.has(shop)) return memo.get(shop);
  const snap = await getSnapshot(shop, SNAP).catch(() => null);
  const d = snap?.data || {};
  const m = { map: new Map(Object.entries(d.parcels || {})), last: d.last || null, count: d.count || 0 };
  memo.set(shop, m);
  return m;
}

async function save(shop, m) {
  const list = [...m.map.entries()].sort((a, b) => String(b[1].at).localeCompare(String(a[1].at))).slice(0, MAX_SAVED);
  m.map = new Map(list);
  await saveSnapshot(shop, SNAP, { parcels: Object.fromEntries(list), last: m.last, count: m.count });
}

// Save one update. Returns false when it is older than what we already have (updates can arrive out of order).
export function rememberDex(shop, ev) {
  const job = (chains.get(shop) || Promise.resolve()).then(async () => {
    const m = await load(shop);
    m.count++;
    m.last = { at: ev.receivedAt, tracking: ev.tracking, order: ev.orderId, status: ev.status };
    const old = m.map.get(ev.tracking);
    const newer = !old || String(old.at) <= ev.at;
    if (newer) m.map.set(ev.tracking, { status: ev.status, at: ev.at, order: ev.orderId, location: ev.location });
    await save(shop, m);
    return newer;
  });
  chains.set(shop, job.catch(() => {}));
  return job;
}

// For the hourly check: Map(TRACKING -> { status, at, order }) of the current store
export async function dexStatuses() {
  return (await load(current().shop)).map;
}

// ---------- Every call to the webhook (also rejected ones), so we can see if DEX reaches us at all ----------
const ATT_SHOP = '_all';
let attempts = null;
let attSaveAt = 0;
async function loadAttempts() {
  if (!attempts) attempts = (await getSnapshot(ATT_SHOP, 'dex-attempts').catch(() => null))?.data?.list || [];
  return attempts;
}
export async function noteAttempt(a) {
  const list = await loadAttempts();
  list.unshift({ at: new Date().toISOString(), ...a });
  attempts = list.slice(0, 30);
  if (Date.now() - attSaveAt > 5000 || !a.ok) { attSaveAt = Date.now(); await saveSnapshot(ATT_SHOP, 'dex-attempts', { list: attempts }).catch(() => {}); }
}

export async function dexInfo(shop) {
  const m = await load(shop);
  const list = await loadAttempts().catch(() => []);
  // Rejected calls have no store; show them to every store (only reason, time and header names, no secrets)
  const recent = list.filter((a) => !a.shop || a.shop === shop).slice(0, 10).map(({ shop: _s, ...a }) => a);
  return { last: m.last, count: m.count, parcels: m.map.size, attempts: recent };
}

export const forgetDex = (shop) => memo.delete(shop);

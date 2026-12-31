import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { base, config, getCouriers, mergeSettings, runForShop, DEFAULT_SETTINGS, COURIER_INFO, SECRET_FIELDS } from './config.js';
import { runSync, runImport, getState, dropState, applyDexUpdate } from './sync.js';
import { dexToken, shopForToken, shopForDarazSignature, readDexPayload, rememberDex, dexInfo, forgetDex, noteAttempt } from './dexhook.js';
import { trackAny, courierFromNumber } from './couriers.js';
import { shopName, productReport, gql, orderCheck, ordersBeforeStart } from './shopify.js';
import { duplicateOrders, explainError } from './duplicates.js';
import { upsellStats, rangeFrom } from './upsellstats.js';
import { dispatchSummary } from './dispatch.js';
import { deleteSnapshots, initDb, getShop, saveShop, listActiveShops, deactivateShop, deleteShop, addReview, listReviews, countReviews, getReview, setReviewStatus, deleteReview, updateReview } from './db.js';
import { adsReport, checkAccounts, cleanAccounts, clearAdsCache, refreshPreset } from './ads.js';
import { refreshPayments, importPayments, paymentsList, postexRaw, mnpRaw } from './payments.js';
import { productInfo, syncProduct, syncPopup, schedulePopup, upsellCfg, POPUP_CODE_HASH, allProducts, uploadPhoto, photosFromUrls, resolvePhotos, deletePhotos, orderHasProduct, NS as REVIEWS_NS } from './reviews.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.set('trust proxy', true);

const isShop = (s) => /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(String(s || ''));
const safeEq = (a, b) => {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

// ---------- Shopify webhooks (raw body needed for the HMAC check) ----------
app.post('/webhooks', express.raw({ type: '*/*', limit: '2mb' }), async (req, res) => {
  const hmac = req.get('x-shopify-hmac-sha256') || '';
  const ok = base.apps.some((a) => safeEq(crypto.createHmac('sha256', a.secret).update(req.body || '').digest('base64'), hmac));
  if (!ok) return res.status(401).send('Invalid HMAC');
  const topic = req.get('x-shopify-topic') || '';
  const shop = req.get('x-shopify-shop-domain') || '';
  res.status(200).send('ok');
  try {
    if (!isShop(shop)) return;
    if (topic === 'app/uninstalled') { await deactivateShop(shop); forget(shop); }
    else if (topic === 'shop/redact') { await deleteShop(shop); forget(shop); }
    // customers/data_request and customers/redact: this app does not store customer data, nothing to do.
    console.log(JSON.stringify({ webhook: topic, shop }));
  } catch (e) { console.error('Webhook error', topic, shop, e.message); }
});

// ---------- DEX (Daraz Express) status webhook ----------
// DEX sends every parcel status change here with the store's token in the "api-token" header.
// DEX needs {"success":true} back. We answer at once and update Shopify right after.
app.get('/webhooks/dex', (_req, res) => res.json({ success: true, message: 'DEX status webhook is ready. Send updates with POST.' }));
app.post('/webhooks/dex', express.raw({ type: '*/*', limit: '1mb' }), async (req, res) => {
  const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body || '');
  const info = { ip: req.ip, contentType: String(req.get('content-type') || '').slice(0, 60), headers: Object.keys(req.headers).filter((h) => !/^(x-forwarded|x-real-ip|cf-|true-client|rndr|x-request-id|traceparent|accept-encoding|connection|host$)/.test(h)).join(', ').slice(0, 300) };
  const reject = (code, reason) => {
    noteAttempt({ ok: false, reason, ...info, preview: raw.replace(/\s+/g, ' ').slice(0, 200) }).catch(() => {});
    console.warn(JSON.stringify({ dexWebhookRejected: reason, ...info }));
    return res.status(code).json({ success: false, message: reason });
  };
  let body;
  try { body = JSON.parse(raw); }
  catch {
    // Form post (a=b&c=d): read it as fields
    if (/=/.test(raw) && !/^\s*[{[]/.test(raw)) body = Object.fromEntries(new URLSearchParams(raw));
    else return reject(400, 'Body must be JSON');
  }
  const list = (Array.isArray(body) ? body : [body]).slice(0, 500);
  // Token: "api-token" header as agreed with DEX (other common spellings accepted too)
  const bearer = /^Bearer\s+(.+)$/i.exec(req.get('authorization') || '')?.[1];
  const token = req.get('api-token') || req.get('api_token') || req.get('apitoken') || req.get('x-api-token') || bearer || req.get('authorization') || req.query.token || req.query['api-token'];
  let shop;
  try { shop = (await shopForToken(token)) || (await shopForDarazSignature(raw, req.get('authorization'))); }
  catch (e) { console.error('DEX webhook: store lookup failed', e.message); return res.status(500).json({ success: false, message: 'Server busy, please retry' }); }
  if (!shop) return reject(401, token ? 'Wrong api-token' : 'No api-token header');
  const events = list.map(readDexPayload).filter(Boolean);
  if (!events.length) {
    // Real call from DEX/Daraz but not a parcel status (e.g. a test or another message type): say OK, change nothing
    noteAttempt({ ok: true, shop, reason: 'Received, but no tracking number/status inside (nothing changed)', ...info, preview: raw.replace(/\s+/g, ' ').slice(0, 200) }).catch(() => {});
    return res.json({ success: true });
  }
  noteAttempt({ ok: true, shop, reason: `${events.length} update(s)`, ...info }).catch(() => {});
  try {
    const newer = [];
    for (const ev of events) if (await rememberDex(shop, ev)) newer.push(ev);
    res.json({ success: true });
    console.log(JSON.stringify({ dexWebhook: shop, updates: events.map((e) => `${e.tracking}:${e.status}`).join(',').slice(0, 300) }));
    const ctx = await loadCtx(shop);
    if (!ctx?.accessToken) return;
    for (const ev of newer) {
      await runForShop(ctx, () => applyDexUpdate(ev)).catch((e) => console.warn('DEX webhook apply failed', shop, ev.tracking, e.message));
    }
  } catch (e) {
    console.error('DEX webhook failed', shop, e.message);
    if (!res.headersSent) res.status(500).json({ success: false, message: 'Could not save, please retry' });
  }
});

app.use(express.json({ limit: '10mb' }));

// ---------- Store context ----------
const ctxs = new Map(); // shop -> { shop, accessToken, settings, cache }
function forget(shop) { ctxs.delete(shop); dropState(shop); forgetDex(shop); }

async function loadCtx(shop) {
  if (ctxs.has(shop)) return ctxs.get(shop);
  const rec = await getShop(shop);
  if (!rec) return null;
  const ctx = {
    shop, accessToken: rec.active ? rec.accessToken : '', settings: mergeSettings(rec.settings), cache: {},
    onUnauthorized: () => { ctx.accessToken = ''; deactivateShop(shop).catch(() => {}); },
  };
  ctxs.set(shop, ctx);
  return ctx;
}

// Session token from App Bridge (Authorization: Bearer ...) -> { shop, raw, app } or null
function readSessionToken(header) {
  const m = /^Bearer (.+)$/.exec(header || '');
  if (!m) return null;
  const [h, p, sig] = m[1].split('.');
  if (!h || !p || !sig) return null;
  try {
    const c = JSON.parse(Buffer.from(p, 'base64url').toString());
    const app = base.apps.find((a) => a.id === c.aud);
    if (!app) return null;
    const expected = crypto.createHmac('sha256', app.secret).update(`${h}.${p}`).digest('base64url');
    if (!safeEq(expected, sig)) return null;
    const now = Date.now() / 1000;
    if (c.exp < now - 10 || (c.nbf && c.nbf > now + 10)) return null;
    const shop = new URL(c.dest).hostname;
    return isShop(shop) ? { shop, raw: m[1], app } : null;
  } catch { return null; }
}

// Which of our Shopify apps opened the page (Shopify signs the URL with that app's secret)
function appForQuery(q) {
  const { hmac, ...rest } = q;
  if (!hmac) return base.apps[0];
  const msg = Object.keys(rest).sort().map((k) => `${k}=${Array.isArray(rest[k]) ? rest[k].join(',') : rest[k]}`).join('&');
  return base.apps.find((a) => safeEq(crypto.createHmac('sha256', a.secret).update(msg).digest('hex'), String(hmac))) || base.apps[0];
}

// First time a store opens the app: swap the session token for a permanent (offline) access token
const exchanging = new Map();
async function install(shop, sessionToken, app) {
  const res = await fetch(`https://${shop}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      client_id: app.id,
      client_secret: app.secret,
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      subject_token: sessionToken,
      subject_token_type: 'urn:ietf:params:oauth:token-type:id_token',
      requested_token_type: 'urn:shopify:params:oauth:token-type:offline-access-token',
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) throw new Error(`Install failed (HTTP ${res.status}): ${JSON.stringify(body).slice(0, 200)}`);
  const old = await getShop(shop);
  await saveShop(shop, { accessToken: body.access_token, scope: body.scope || '', settings: old?.settings || {}, clientId: app.id, installedAt: old?.installedAt || new Date().toISOString() });
  forget(shop);
  const ctx = await loadCtx(shop);
  if (base.appUrl) {
    await runForShop(ctx, () => gql(
      `mutation($t:WebhookSubscriptionTopic!,$s:WebhookSubscriptionInput!){ webhookSubscriptionCreate(topic:$t, webhookSubscription:$s){ userErrors{ message } } }`,
      { t: 'APP_UNINSTALLED', s: { callbackUrl: `${base.appUrl}/webhooks`, format: 'JSON' } }
    )).catch((e) => console.warn('Webhook register failed', shop, e.message));
  }
  console.log(JSON.stringify({ installed: shop, scope: body.scope }));
  return ctx;
}

async function requireShop(req, res, next) {
  const t = readSessionToken(req.get('authorization'));
  if (!t) return res.status(401).json({ error: 'Please open this app from Shopify admin.' });
  try {
    let ctx = await loadCtx(t.shop);
    if (!ctx?.accessToken) {
      if (!exchanging.has(t.shop)) exchanging.set(t.shop, install(t.shop, t.raw, t.app).finally(() => exchanging.delete(t.shop)));
      ctx = await exchanging.get(t.shop);
    }
    req.ctx = ctx;
    runForShop(ctx, next);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}

// ---------- Pages ----------
const page = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
const privacy = fs.readFileSync(path.join(__dirname, 'public', 'privacy.html'), 'utf8');

const PAGES = { '/': 'home', '/delivered': 'delivered', '/returned': 'returned', '/reviews': 'reviews', '/ads': 'ads', '/payments': 'payments', '/dispatch': 'dispatch', '/upsell': 'upsell', '/settings': 'settings' };
app.get(Object.keys(PAGES), (req, res) => {
  const shop = isShop(req.query.shop) ? req.query.shop : '';
  res.setHeader('Content-Security-Policy', `frame-ancestors ${shop ? 'https://' + shop : 'https://*.myshopify.com'} https://admin.shopify.com;`);
  const session = req.query.host ? 'appbridge' : '';
  res.type('html').send(page.replace('__SESSION__', session).replace('__API_KEY__', appForQuery(req.query)?.id || '').replace('__PAGE__', PAGES[req.path]));
});

app.get('/privacy', (_req, res) => {
  res.type('html').send(privacy.replaceAll('__APP_NAME__', base.appName).replaceAll('__EMAIL__', base.supportEmail || 'the support email on our app listing'));
});

app.get('/health', (_req, res) => res.json({ ok: true }));

// ---------- Hourly check for every store ----------
let allRunning = false;
async function runAll() {
  if (allRunning) return;
  allRunning = true;
  try {
    for (const shop of await listActiveShops()) {
      try {
        const ctx = await loadCtx(shop);
        if (ctx?.accessToken) await runForShop(ctx, runSync);
        // Courier payments: new delivered/returned parcels + PostEx payment status
        if (ctx?.accessToken) await runForShop(ctx, () => refreshPayments()).catch((e) => console.warn('Payments refresh failed', shop, e.message));
        // Keep the Ads ROAS page ready (saved copy, so it opens at once)
        if (ctx?.accessToken && ctx.settings.ads?.token) {
          for (const n of [30, 7]) await runForShop(ctx, () => refreshPreset(n)).catch((e) => console.warn('Ads snapshot failed', shop, e.message));
        }
      } catch (e) { console.error('Sync failed', shop, e.message); }
    }
  } catch (e) { console.error('runAll failed', e.message); }
  finally { allRunning = false; }
}

// cron-job.org opens this link every hour so the free server wakes up and runs the check
app.get('/cron', (req, res) => {
  const key = String(req.query.key || '');
  if (!base.cronSecret || !safeEq(key, base.cronSecret)) return res.status(401).json({ error: 'Invalid key' });
  res.json({ started: !allRunning });
  runAll();
});

// ---------- Product reviews: form on the store's product page sends reviews here ----------
const hits = new Map(); // ip -> [times]
function tooMany(key, max, ms) {
  const now = Date.now();
  const list = (hits.get(key) || []).filter((t) => now - t < ms);
  list.push(now); hits.set(key, list);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((t) => now - t < ms)) hits.delete(k);
  return list.length > max;
}
const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim().slice(0, max);

app.use('/reviews', (req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});

app.get('/reviews/ping', (_req, res) => res.json({ ok: true }));

// Photo sent from the review form as "data:image/jpeg;base64,..." -> { buf, mime } or null
function readPhoto(dataUrl) {
  const m = /^data:(image\/(jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
  if (!m) return null;
  const buf = Buffer.from(m[3], 'base64');
  if (buf.length < 100 || buf.length > 4 * 1024 * 1024) return null;
  const isJpg = buf[0] === 0xff && buf[1] === 0xd8; const isPng = buf[0] === 0x89 && buf[1] === 0x50;
  const isWebp = buf.slice(8, 12).toString() === 'WEBP';
  return isJpg || isPng || isWebp ? { buf, mime: m[1] } : null;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

app.post('/reviews/submit', async (req, res) => {
  const b = req.body || {};
  if (b.website) return res.json({ ok: true, published: false }); // hidden field only bots fill in
  const shop = String(b.shop || '').toLowerCase();
  const productId = String(b.productId || '').replace(/\D/g, '');
  const rating = Math.round(Number(b.rating));
  const name = clean(b.name, 60);
  const title = clean(b.title, 120);
  const body = clean(b.body, 2000);
  if (!isShop(shop) || !productId) return res.status(400).json({ error: 'Invalid store or product.' });
  if (!(rating >= 1 && rating <= 5)) return res.status(400).json({ error: 'Please choose a star rating.' });
  if (!name) return res.status(400).json({ error: 'Please enter your name.' });
  if (body.length < 3) return res.status(400).json({ error: 'Please write your review.' });
  if (tooMany('ip:' + req.ip, 10, 3600000) || tooMany('shop:' + shop, 300, 86400000)) {
    return res.status(429).json({ error: 'Too many reviews. Please try again later.' });
  }
  try {
    const ctx = await loadCtx(shop);
    if (!ctx?.accessToken) return res.status(400).json({ error: 'Reviews are not active for this store.' });
    await runForShop(ctx, async () => {
      let product = null;
      try {
        product = await productInfo(productId);
        if (!product) return res.status(400).json({ error: 'Product not found.' });
      } catch { /* no product permission yet: use what the page sent */ }
      const autoPublish = Boolean(ctx.settings.reviews?.autoPublish);
      // Item type (variant), e.g. "2 liters"
      let variant = product?.variants?.get(String(b.variantId || '').replace(/\D/g, '')) || '';
      if (/^default title$/i.test(variant)) variant = '';
      // Verified: the order number they typed exists and has this product
      let verified = false;
      if (clean(b.orderNumber, 30)) { try { verified = await orderHasProduct(clean(b.orderNumber, 30), productId); } catch { /* ignore */ } }
      // Photos (max 3) go to the store's Shopify Files
      const photos = [];
      for (const [i, p] of (Array.isArray(b.photos) ? b.photos.slice(0, 3) : []).entries()) {
        const ph = readPhoto(p);
        if (!ph) continue;
        try { photos.push({ id: await uploadPhoto(ph.buf, ph.mime, `review-${productId}-${Date.now()}-${i + 1}.${ph.mime.split('/')[1].replace('jpeg', 'jpg')}`) }); }
        catch (e) { console.warn('Review photo not saved', shop, e.message); break; }
      }
      for (let t = 0; t < 5 && photos.some((p) => !p.url && !p.failed); t++) {
        await wait(1500);
        try { await resolvePhotos(photos); } catch { break; }
      }
      const r = await addReview(shop, {
        productId, rating, name, title, body, variant, verified, photos,
        productTitle: product?.title || clean(b.productTitle, 200),
        productHandle: product?.handle || clean(b.productHandle, 200),
        status: autoPublish ? 'published' : 'pending',
      });
      let published = false;
      if (autoPublish) {
        try { await syncProduct(productId); published = true; } catch (e) { console.warn('Review sync failed', shop, e.message); }
      }
      console.log(JSON.stringify({ review: r.id, shop, productId, rating, status: r.status, photos: photos.length, verified }));
      res.json({ ok: true, published, verified });
    });
  } catch (e) {
    console.error('Review submit failed', shop, e.message);
    res.status(500).json({ error: 'Could not save your review. Please try again.' });
  }
});

// ---------- API (always for the store that opened the app) ----------
app.get('/api/status', requireShop, async (_req, res) => {
  let shop = null;
  let shopError = null;
  try { shop = await shopName(); } catch (e) { shopError = e.message; }
  const state = getState();
  res.json({
    shop, shopError,
    dryRun: config.dryRun,
    everyMinutes: config.everyMinutes,
    lookbackDays: config.lookbackDays,
    startOrder: config.startOrder,
    returnTag: config.returnTag,
    couriers: await Promise.all(getCouriers().map(async (c) => ({
      name: c.name, enabled: c.enabled, configured: Boolean(c.trackUrl),
      // DEX sends updates itself (webhook): counts as ON once the first update has arrived
      webhook: c.key === 'dex' ? ((await dexInfo(config.shop).catch(() => null))?.count || 0) > 0 : false,
    }))),
    running: state.running, lastRun: state.lastRun, lastSummary: state.lastSummary, log: state.log.slice(0, 100),
    orders: [...state.orders.values()].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))),
  });
});

app.get('/api/reviews', requireShop, async (req, res) => {
  const status = ['pending', 'published', 'hidden'].includes(req.query.status) ? req.query.status : '';
  const PER = 100;
  const page = Math.max(1, Math.floor(Number(req.query.page) || 1));
  const q = String(req.query.q || '').trim().slice(0, 100);
  const rating = [1, 2, 3, 4, 5].includes(Number(req.query.rating)) ? Number(req.query.rating) : 0;
  // After an app update: send the new popup code to the store once
  if (req.ctx.settings.reviews?.popup && req.ctx.popupCode !== POPUP_CODE_HASH) { req.ctx.popupCode = POPUP_CODE_HASH; schedulePopup(); }
  const { rows: reviews, total } = await listReviews(req.ctx.shop, { status, q, rating, limit: PER, offset: (page - 1) * PER, withTotal: true });
  // Photos Shopify was still processing: get their links now (a few at a time)
  for (const r of reviews.filter((x) => x.photos.some((p) => !p.url && !p.failed)).slice(0, 30)) {
    try { if (await resolvePhotos(r.photos)) await updateReview(req.ctx.shop, r.id, { photos: r.photos }); } catch { break; }
  }
  res.json({
    total, page, perPage: PER,
    reviews,
    counts: await countReviews(req.ctx.shop),
    autoPublish: Boolean(req.ctx.settings.reviews?.autoPublish),
    showDate: Boolean(req.ctx.settings.reviews?.showDate),
    popup: Boolean(req.ctx.settings.reviews?.popup),
    popupMin: Number(req.ctx.settings.reviews?.popupMin) || 4,
    popupDelay: Number(req.ctx.settings.reviews?.popupDelay) || 6,
    popupShow: Number(req.ctx.settings.reviews?.popupShow) || 7,
    popupGap: Number(req.ctx.settings.reviews?.popupGap) || 5,
    appUrl: base.appUrl, namespace: REVIEWS_NS,
  });
});

// action: publish | hide | delete | verify | unverify
app.post('/api/reviews/:id', requireShop, async (req, res) => {
  const id = Number(req.params.id);
  const action = String(req.body?.action || '');
  const r = await getReview(req.ctx.shop, id);
  if (!r) return res.status(404).json({ error: 'Review not found' });
  if (action === 'delete') { await deleteReview(req.ctx.shop, id); await deletePhotos(r.photos); }
  else if (action === 'verify' || action === 'unverify') await updateReview(req.ctx.shop, id, { verified: action === 'verify' });
  else if (action === 'publish' || action === 'hide') await setReviewStatus(req.ctx.shop, id, action === 'publish' ? 'published' : 'hidden');
  else return res.status(400).json({ error: 'Unknown action' });
  // Update the product page if this review was (or is now) on it
  if (r.status === 'published' || action === 'publish') {
    try { await syncProduct(r.productId); } catch (e) {
      if (action === 'publish') await setReviewStatus(req.ctx.shop, id, r.status);
      return res.status(400).json({ error: e.message });
    }
  }
  res.json({ ok: true });
});

// Download reviews: { ids:[...] } or { status, q, rating } (everything matching the filter)
app.post('/api/reviews-export', requireShop, async (req, res) => {
  const b = req.body || {};
  let list;
  if (Array.isArray(b.ids) && b.ids.length) {
    list = [];
    for (const id of [...new Set(b.ids.map(Number))].slice(0, 20000)) { const r = await getReview(req.ctx.shop, id); if (r) list.push(r); }
  } else {
    const status = ['pending', 'published', 'hidden'].includes(b.status) ? b.status : '';
    const rating = [1, 2, 3, 4, 5].includes(Number(b.rating)) ? Number(b.rating) : 0;
    list = await listReviews(req.ctx.shop, { status, rating, q: String(b.q || '').trim().slice(0, 100), limit: 50000 });
  }
  res.json({ reviews: list });
});

// Many reviews at once: { action, ids:[...] } or { action, all:true, status, q, rating } (everything matching the filter)
app.post('/api/reviews-bulk', requireShop, async (req, res) => {
  const b = req.body || {};
  const action = String(b.action || '');
  if (!['publish', 'hide', 'delete', 'verify', 'unverify'].includes(action)) return res.status(400).json({ error: 'Unknown action' });
  let list;
  if (b.all) {
    const status = ['pending', 'published', 'hidden'].includes(b.status) ? b.status : '';
    const rating = [1, 2, 3, 4, 5].includes(Number(b.rating)) ? Number(b.rating) : 0;
    list = await listReviews(req.ctx.shop, { status, rating, q: String(b.q || '').trim().slice(0, 100), limit: 20000 });
  } else {
    const ids = [...new Set((Array.isArray(b.ids) ? b.ids : []).map(Number).filter((n) => n > 0))].slice(0, 20000);
    list = [];
    for (const id of ids) { const r = await getReview(req.ctx.shop, id); if (r) list.push(r); }
  }
  if (!list.length) return res.status(400).json({ error: 'No reviews selected' });
  const products = new Set();
  for (const r of list) {
    if (action === 'delete') { await deleteReview(req.ctx.shop, r.id); await deletePhotos(r.photos); }
    else if (action === 'verify' || action === 'unverify') await updateReview(req.ctx.shop, r.id, { verified: action === 'verify' });
    else await setReviewStatus(req.ctx.shop, r.id, action === 'publish' ? 'published' : 'hidden');
    if (r.status === 'published' || action === 'publish') products.add(r.productId);
  }
  // Update each product page once
  let failed = '';
  for (const id of products) {
    try { await syncProduct(id); } catch (e) { failed = e.message; break; }
  }
  if (failed) return res.status(400).json({ error: `Saved, but the store was not updated: ${failed}` });
  res.json({ ok: true, done: list.length, products: products.size });
});

// Bulk upload: rows from a CSV / Excel file -> { product, rating, name, title, body, date }
// "product" can be the product link, handle, ID or exact title.
function parseDate(v) {
  const s = String(v ?? '').trim();
  if (!s) return null;
  let d;
  const m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})/.exec(s); // 25/11/2026 (day first)
  if (m) d = new Date(Date.UTC(+m[3], +m[2] - 1, +m[1]));
  else if (/^\d{5}(\.\d+)?$/.test(s)) d = new Date(Date.UTC(1899, 11, 30) + Number(s) * 86400000); // Excel date number
  else d = new Date(s);
  return Number.isNaN(d.getTime()) || d.getTime() > Date.now() + 86400000 || d.getUTCFullYear() < 2000 ? null : d.toISOString();
}

app.post('/api/reviews-import', requireShop, async (req, res) => {
  const rows = Array.isArray(req.body?.rows) ? req.body.rows.slice(0, 5000) : [];
  if (!rows.length) return res.status(400).json({ error: 'No rows found in file' });
  const status = req.body.publish ? 'published' : 'pending';
  let products;
  try { products = await allProducts(); } catch (e) { return res.status(400).json({ error: e.message }); }
  const byId = new Map(), byHandle = new Map(), byTitle = new Map();
  for (const p of products) { byId.set(p.id, p); byHandle.set(p.handle.toLowerCase(), p); byTitle.set(p.title.trim().toLowerCase(), p); }
  const find = (v) => {
    const s = String(v ?? '').trim();
    if (!s) return null;
    const handle = (/\/products\/([^/?#]+)/.exec(s) || [])[1];
    if (handle) return byHandle.get(decodeURIComponent(handle).toLowerCase()) || null;
    const id = s.replace(/^gid:\/\/shopify\/Product\//, '');
    return byId.get(id) || byHandle.get(s.toLowerCase()) || byTitle.get(s.toLowerCase()) || null;
  };
  const out = { added: 0, skipped: 0, problems: [] };
  let photoProblem = '';
  const touched = new Set();
  for (const [i, r] of rows.entries()) {
    const line = i + 2; // row 1 = headings
    const p = find(r.product);
    const rating = Math.round(Number(String(r.rating ?? '').replace(/[^\d.]/g, '')));
    const body = clean(r.body, 2000);
    const problem = !p ? `product "${clean(r.product, 60)}" not found` : !(rating >= 1 && rating <= 5) ? 'rating must be 1 to 5' : !body ? 'review text is empty' : '';
    if (problem) { out.skipped++; if (out.problems.length < 50) out.problems.push(`Row ${line}: ${problem}`); continue; }
    // Photo links (Loox / Judge.me exports): Shopify copies them into the store's Files
    let photos = [];
    const urls = String(r.photos ?? '').split(/[\s,;|]+/).filter((u) => /^https:\/\/\S+$/i.test(u)).slice(0, 3);
    if (urls.length && !photoProblem) {
      try { photos = (await photosFromUrls(urls)).map((pid) => ({ id: pid })); }
      catch (e) { photoProblem = e.message; out.problems.push(`Photos not copied: ${e.message}`); }
    }
    await addReview(req.ctx.shop, {
      productId: p.id, productTitle: p.title, productHandle: p.handle, rating, body,
      name: clean(r.name, 60) || 'Customer', title: clean(r.title, 120), status, createdAt: parseDate(r.date),
      variant: clean(r.variant, 80), verified: /^(1|y|yes|true|verified|haan|ha)$/i.test(String(r.verified ?? '').trim()), photos,
    });
    out.added++;
    touched.add(p.id);
  }
  if (status === 'published') {
    for (const id of touched) {
      try { await syncProduct(id); } catch (e) { out.problems.push(`Product ${id}: not updated on the store (${e.message})`); break; }
    }
  }
  out.products = touched.size;
  res.json(out);
});

app.post('/api/reviews-settings', requireShop, async (req, res) => {
  const rec = await getShop(req.ctx.shop);
  const old = req.ctx.settings.reviews || {};
  const b = req.body || {};
  const next = {
    autoPublish: Boolean(b.autoPublish), showDate: Boolean(b.showDate),
    popup: Boolean(b.popup), popupMin: [1, 2, 3, 4, 5].includes(Number(b.popupMin)) ? Number(b.popupMin) : 4,
    popupDelay: Math.min(60, Math.max(1, Number(b.popupDelay) || 6)),
    popupShow: Math.min(60, Math.max(2, Number(b.popupShow) || 7)),
    popupGap: Math.min(300, Math.max(1, Number(b.popupGap) || 5)),
  };
  const settings = { ...(rec.settings || {}), reviews: next };
  await saveShop(req.ctx.shop, { ...rec, settings, shop: undefined, active: undefined });
  req.ctx.settings = mergeSettings(settings);
  // Show/hide date changes what the store shows: update every product that has reviews
  if (Boolean(old.showDate) !== next.showDate) {
    const ids = [...new Set((await listReviews(req.ctx.shop, { status: 'published', limit: 100000 })).map((r) => r.productId))];
    for (const id of ids) {
      try { await syncProduct(id); } catch (e) { return res.status(400).json({ error: e.message }); }
    }
  }
  if (old.popup !== next.popup || old.popupMin !== next.popupMin || old.popupDelay !== next.popupDelay || old.popupShow !== next.popupShow || old.popupGap !== next.popupGap) {
    try { const v = await syncPopup(); return res.json({ ok: true, popupCount: v.items.length }); }
    catch (e) { return res.status(400).json({ error: `Popup not updated: ${e.message}` }); }
  }
  res.json({ ok: true });
});

// ---------- Upsell: "Frequently bought together" + cart upsell ----------
const cleanPicks = (a) => (Array.isArray(a) ? a : []).slice(0, 12).map((p) => ({
  id: String(p.id || '').slice(0, 80), handle: String(p.handle || '').slice(0, 200),
  title: String(p.title || '').slice(0, 200), image: String(p.image || '').slice(0, 500),
})).filter((p) => /^[\w-]+$/.test(p.handle));

app.get('/api/upsell', requireShop, async (req, res) => {
  const u = req.ctx.settings.upsell || {};
  // After an app update: send the new store code once
  const fresh = req.ctx.popupCode === POPUP_CODE_HASH;
  if (upsellCfg(u) && !fresh) { req.ctx.popupCode = POPUP_CODE_HASH; schedulePopup(); }
  const pasted = Boolean(req.ctx.settings.reviews?.popup) || Boolean(upsellCfg(u));
  res.json({ upsell: u, popupOn: Boolean(req.ctx.settings.reviews?.popup), pasted, codeSent: fresh });
});

app.get('/api/upsell-products', requireShop, async (req, res) => {
  const q = String(req.query.q || '').replace(/["\\]/g, ' ').trim().slice(0, 60);
  try {
    const d = await gql(
      `query($q:String){ products(first:15, query:$q, sortKey:TITLE){ nodes{ id title handle status featuredImage{ url } } } }`,
      { q: `status:active${q ? ` title:*${q}*` : ''}` }
    );
    res.json({ products: d.products.nodes.map((p) => ({ id: p.id.split('/').pop(), title: p.title, handle: p.handle, image: p.featuredImage?.url || '' })) });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.get('/api/upsell-stats', requireShop, async (req, res) => {
  const [from, to] = rangeFrom(req.query);
  try { res.json(await upsellStats(from, to)); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

app.post('/api/upsell-settings', requireShop, async (req, res) => {
  const rec = await getShop(req.ctx.shop);
  const b = req.body || {};
  const part = (x = {}) => ({
    on: Boolean(x.on), title: String(x.title || '').slice(0, 60), max: Math.min(6, Math.max(1, Number(x.max) || 3)),
    mode: x.mode === 'pick' ? 'pick' : 'auto', picks: cleanPicks(x.picks),
  });
  const upsell = { fbt: { ...part(b.fbt), avoid: String(b.fbt?.avoid || '').slice(0, 300) }, cart: part(b.cart), color: /^#[0-9a-f]{6}$/i.test(b.color || '') ? b.color : '#1a1a1a', btn: String(b.btn || '').slice(0, 40) };
  const settings = { ...(rec.settings || {}), upsell };
  await saveShop(req.ctx.shop, { ...rec, settings, shop: undefined, active: undefined });
  req.ctx.settings = mergeSettings(settings);
  try { await syncPopup(); res.json({ ok: true }); }
  catch (e) { res.status(400).json({ error: `Not sent to the store: ${e.message}` }); }
});

// ---------- Meta ads (read only) ----------
async function saveAds(req, ads, clear = true) {
  const rec = await getShop(req.ctx.shop);
  const settings = { ...(rec.settings || {}), ads };
  await saveShop(req.ctx.shop, { ...rec, settings, shop: undefined, active: undefined });
  req.ctx.settings = mergeSettings(settings);
  if (clear) { clearAdsCache(); await deleteSnapshots(req.ctx.shop).catch(() => {}); }
}

app.get('/api/ads/settings', requireShop, (req, res) => {
  const a = req.ctx.settings.ads || {};
  res.json({ hasToken: Boolean(a.token), accounts: (a.accounts || []).join(', '), accountNames: a.accountNames || [] });
});

app.post('/api/ads/settings', requireShop, async (req, res) => {
  try {
    const old = req.ctx.settings.ads || {};
    if (req.body?.disconnect) { await saveAds(req, { links: old.links || {} }); return res.json({ ok: true }); }
    const token = String(req.body?.token || '').trim().slice(0, 1000) || old.token || '';
    const accounts = cleanAccounts(req.body?.accounts);
    const accountNames = await checkAccounts(token, accounts);
    await saveAds(req, { ...old, token, accounts, accountNames });
    res.json({ ok: true, accountNames });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.get('/api/ads/report', requireShop, async (req, res) => {
  try { res.json(await adsReport(String(req.query.from || ''), String(req.query.to || ''), req.query.refresh === '1', Number(req.query.preset) || 0)); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

// Profit settings: courier charges, and cost per piece typed for a product (overrides Shopify "Cost per item")
app.post('/api/ads/costs', requireShop, async (req, res) => {
  const old = req.ctx.settings.ads || {};
  const num = (v) => Math.max(0, Math.min(1e9, Number(String(v ?? '').replace(/[^\d.]/g, '')) || 0));
  const next = { ...old };
  const b = req.body || {};
  if (b.fees) next.fees = { delivery: num(b.fees.delivery), ret: num(b.fees.ret), codPct: Math.min(100, num(b.fees.codPct)) };
  if (b.productId != null || b.variantId != null) {
    const id = b.variantId != null ? (String(b.variantId).replace(/\D/g, '') ? 'v:' + String(b.variantId).replace(/\D/g, '') : '') : String(b.productId).replace(/\D/g, '');
    if (!id) return res.status(400).json({ error: 'Invalid product' });
    const costs = { ...(old.costs || {}) };
    if (num(b.cost) > 0) costs[id] = num(b.cost); else delete costs[id];
    next.costs = costs;
  }
  await saveAds(req, next, false);
  res.json({ ok: true });
});

// Link an ad or a whole campaign to a product. productId '' = automatic, 'none' = not a product ad
app.post('/api/ads/link', requireShop, async (req, res) => {
  const key = String(req.body?.key || '');
  if (!/^(ad|campaign):\d+$/.test(key)) return res.status(400).json({ error: 'Invalid ad' });
  const pid = String(req.body?.productId || '').replace(/[^\dnoe]/g, '');
  const old = req.ctx.settings.ads || {};
  const links = { ...(old.links || {}) };
  if (pid === '' ) delete links[key]; else if (pid === 'none' || /^\d+$/.test(pid)) links[key] = pid; else return res.status(400).json({ error: 'Invalid product' });
  await saveAds(req, { ...old, links }, false);
  res.json({ ok: true });
});

// ---------- Courier payments ----------
app.get('/api/payments', requireShop, async (_req, res) => {
  try { res.json(await paymentsList()); } catch (e) { res.status(500).json({ error: e.message }); }
});

// Runs in the background (can take a few minutes); the page asks /api/payments for progress
app.post('/api/payments/refresh', requireShop, (req, res) => {
  const ctx = req.ctx;
  runForShop(ctx, () => refreshPayments({ force: true, max: 400 })).catch((e) => console.warn('Payments refresh failed', ctx.shop, e.message));
  res.json({ started: true });
});

app.post('/api/payments/import', requireShop, async (req, res) => {
  const rows = Array.isArray(req.body?.rows) ? req.body.rows.slice(0, 20000) : [];
  if (!rows.length) return res.status(400).json({ error: 'No rows found in file' });
  try { res.json(await importPayments(rows, String(req.body.courier || 'Other').slice(0, 30))); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/payments/check', requireShop, async (req, res) => {
  const tn = String(req.query.tn || '').trim();
  try { res.json(courierFromNumber(tn) === 'mnp' ? await mnpRaw(tn) : await postexRaw(tn)); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

app.post('/api/run', requireShop, async (_req, res) => res.json(await runSync()));

app.post('/api/import', requireShop, async (req, res) => {
  const rows = Array.isArray(req.body?.rows) ? req.body.rows.slice(0, 20000) : [];
  if (!rows.length) return res.status(400).json({ error: 'No rows found in file' });
  res.json(await runImport(rows, String(req.body.courier || 'CSV').slice(0, 30)));
});

app.get('/api/product-report', requireShop, async (req, res) => {
  const tag = req.query.type === 'returned' ? config.returnTag : config.deliveredTag;
  try { res.json(await productReport(tag, String(req.query.from || ''), String(req.query.to || ''))); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/duplicates', requireShop, async (req, res) => {
  try {
    res.json(await duplicateOrders({ days: req.query.days, from: String(req.query.from || ''), to: String(req.query.to || ''), includeCancelled: req.query.cancelled === '1' }));
  } catch (e) { res.status(500).json({ error: explainError(e.message) }); }
});

app.get('/api/dispatch', requireShop, async (req, res) => {
  try { res.json(await dispatchSummary(String(req.query.from || ''), String(req.query.to || ''), { fresh: req.query.fresh === '1' })); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/track', requireShop, async (req, res) => {
  const r = await trackAny(String(req.query.company || ''), String(req.query.tn || ''));
  res.json({ courier: r.courier, status: r.status, error: r.error, raw: r.raw });
});

app.get('/api/before-start', requireShop, async (_req, res) => {
  try { res.json(await ordersBeforeStart()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/order-check', requireShop, async (req, res) => {
  try { res.json(await orderCheck(String(req.query.name || ''))); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

// Settings: courier keys are never sent back to the browser, only whether they are saved
app.get('/api/settings', requireShop, (req, res) => {
  const s = structuredClone(req.ctx.settings);
  delete s.ads; // Meta token stays on the server
  for (const [k, c] of Object.entries(s.couriers)) {
    c.saved = {};
    for (const f of SECRET_FIELDS) { c.saved[f] = Boolean(c[f]); c[f] = ''; }
    c.name = COURIER_INFO[k].name;
  }
  const appUrl = base.appUrl || `${req.protocol}://${req.get('host')}`;
  res.json({ settings: s, defaults: DEFAULT_SETTINGS.couriers, dexWebhook: { url: `${appUrl}/webhooks/dex`, token: dexToken(req.ctx.shop) } });
});

app.get('/api/dex-webhook', requireShop, async (req, res) => {
  try { res.json(await dexInfo(req.ctx.shop)); } catch (e) { res.status(500).json({ error: e.message }); }
});

const cleanTag = (v, d) => String(v ?? d).replace(/['"\\,]/g, '').trim().slice(0, 40) || d;

function checkUrl(u) {
  if (!u) return '';
  let url;
  try { url = new URL(u); } catch { throw new Error(`Invalid tracking URL: ${u}`); }
  const h = url.hostname;
  if (url.protocol !== 'https:' || /[{}%]/.test(h) || /^\[|^\d+\.\d+\.\d+\.\d+$/.test(h) || /^localhost$|\.local$|\.internal$/i.test(h)) {
    throw new Error('Tracking URL must start with https:// and use the courier\'s domain name');
  }
  return String(u).slice(0, 500);
}

app.post('/api/settings', requireShop, async (req, res) => {
  try {
    const b = req.body || {};
    const cur = req.ctx.settings;
    const next = {
      dryRun: Boolean(b.dryRun),
      lookbackDays: Math.min(180, Math.max(1, Number(b.lookbackDays) || 30)),
      startOrder: Number(String(b.startOrder ?? '').replace(/\D/g, '') || 0),
      returnTag: cleanTag(b.returnTag, DEFAULT_SETTINGS.returnTag),
      deliveredTag: cleanTag(b.deliveredTag, DEFAULT_SETTINGS.deliveredTag),
      markDelivered: Boolean(b.markDelivered),
      markPaidOnDelivery: Boolean(b.markPaidOnDelivery),
      markFulfillmentDelivered: Boolean(b.markFulfillmentDelivered),
      returnKeywords: String(b.returnKeywords ?? DEFAULT_SETTINGS.returnKeywords).slice(0, 500),
      couriers: {},
      reviews: cur.reviews || {},
      ads: cur.ads || {},
    };
    for (const k of Object.keys(COURIER_INFO)) {
      const old = cur.couriers[k];
      const inc = b.couriers?.[k] || {};
      const headers = String(inc.headers ?? old.headers ?? '{}').trim() || '{}';
      try { JSON.parse(headers); } catch { throw new Error(`${COURIER_INFO[k].name}: headers must be valid JSON`); }
      const c = {
        enabled: Boolean(inc.enabled),
        trackUrl: checkUrl(String(inc.trackUrl ?? old.trackUrl ?? '').trim() || DEFAULT_SETTINGS.couriers[k].trackUrl),
        method: String(inc.method || 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET',
        headers: headers.slice(0, 2000),
        body: String(inc.body ?? old.body ?? '').slice(0, 2000),
        statusPath: String(String(inc.statusPath ?? old.statusPath ?? '').trim() || DEFAULT_SETTINGS.couriers[k].statusPath).slice(0, 200),
      };
      for (const f of SECRET_FIELDS) {
        const v = typeof inc[f] === 'string' ? inc[f].trim() : '';
        c[f] = inc.clear?.[f] ? '' : v ? v.slice(0, 1000) : old[f] || '';
      }
      if (c.enabled && !c.trackUrl) throw new Error(`${COURIER_INFO[k].name}: enter the tracking API URL or turn it off`);
      next.couriers[k] = c;
    }
    const rec = await getShop(req.ctx.shop);
    await saveShop(req.ctx.shop, { ...rec, settings: next, shop: undefined, active: undefined });
    req.ctx.settings = mergeSettings(next);
    req.ctx.cache = {};
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

await initDb();
app.listen(base.port, () => {
  console.log(`${base.appName} running on port ${base.port}`);
  console.log(`Shopify apps configured: ${base.apps.length}`);
  if (!base.clientId || !base.clientSecret) console.warn('WARNING: SHOPIFY_CLIENT_ID / SHOPIFY_CLIENT_SECRET not set');
  if (base.everyMinutes > 0) {
    setTimeout(runAll, 30 * 1000);
    setInterval(runAll, base.everyMinutes * 60 * 1000);
  }
});

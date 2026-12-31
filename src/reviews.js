// Product reviews: customers write them on the product page, the merchant approves them in the app,
// and approved reviews are copied into the product's metafields. The store's product page then shows
// them straight from Shopify (fast, works even while our free server is asleep, and Google can read them).
import fs from 'node:fs';
import crypto from 'node:crypto';
import { config, current, runForShop } from './config.js';
import { gql } from './shopify.js';
import { listReviews, updateReview } from './db.js';

export const NS = 'store_reviews'; // product.metafields.store_reviews.data
const KEEP = 100; // newest approved reviews copied to the product page

const gid = (id) => `gid://shopify/Product/${id}`;

export const SCOPE_HELP = 'Shopify did not allow the app to update products. Add the "read_products,write_products" permissions to the app (Dev Dashboard > app > Versions > new version > Scopes), release it, then open the app in Shopify admin and approve the update.';
const scopeError = (msg) => /access denied|read_products|write_products|ACCESS_DENIED|not approved/i.test(msg);
export const FILES_HELP = 'Photos could not be saved: add the "read_files,write_files" permissions to the app (Dev Dashboard > app > Versions > new version > Scopes), release it, then open the app and approve the update.';

// Product title + handle from Shopify (null if the product does not exist)
export async function productInfo(productId) {
  const d = await gql('query($id:ID!){ product(id:$id){ title handle variants(first:100){ nodes{ id title } } } }', { id: gid(productId) });
  if (!d.product) return null;
  const variants = new Map(d.product.variants.nodes.map((v) => [v.id.split('/').pop(), v.title]));
  return { title: d.product.title, handle: d.product.handle, variants };
}

// ---------- Photos: saved in the store's own Shopify Files (Content > Files), served by Shopify's CDN ----------
function filesError(e) { return new Error(/access denied|write_files|read_files|ACCESS_DENIED/i.test(e.message) ? FILES_HELP : e.message); }

// Upload one photo (Buffer) the customer sent -> Shopify file id
export async function uploadPhoto(buf, mime, filename) {
  try {
    const s = await gql(
      `mutation($i:[StagedUploadInput!]!){ stagedUploadsCreate(input:$i){ stagedTargets{ url resourceUrl parameters{ name value } } userErrors{ message } } }`,
      { i: [{ resource: 'IMAGE', filename, mimeType: mime, httpMethod: 'POST', fileSize: String(buf.length) }] }
    );
    const t = s.stagedUploadsCreate.stagedTargets?.[0];
    if (!t) throw new Error(s.stagedUploadsCreate.userErrors.map((e) => e.message).join('; ') || 'No upload target');
    const form = new FormData();
    for (const p of t.parameters) form.append(p.name, p.value);
    form.append('file', new Blob([buf], { type: mime }), filename);
    const up = await fetch(t.url, { method: 'POST', body: form });
    if (!up.ok) throw new Error(`Photo upload failed (HTTP ${up.status})`);
    return await createFiles([t.resourceUrl], 'Customer review photo').then((ids) => ids[0]);
  } catch (e) { throw filesError(e); }
}

// Let Shopify copy photos from links (bulk upload) -> file ids
export async function photosFromUrls(urls) {
  try { return await createFiles(urls, 'Customer review photo'); } catch (e) { throw filesError(e); }
}

async function createFiles(sources, alt) {
  if (!sources.length) return [];
  const d = await gql(
    `mutation($f:[FileCreateInput!]!){ fileCreate(files:$f){ files{ id } userErrors{ message } } }`,
    { f: sources.map((src) => ({ originalSource: src, contentType: 'IMAGE', alt })) }
  );
  const errs = d.fileCreate.userErrors;
  if (errs.length) throw new Error(errs.map((e) => e.message).join('; '));
  return d.fileCreate.files.map((f) => f.id);
}

// Fill in the CDN link of photos Shopify has finished processing. Returns true if something changed.
export async function resolvePhotos(photos) {
  const need = photos.filter((p) => p.id && !p.url && !p.failed);
  if (!need.length) return false;
  const d = await gql(
    `query($ids:[ID!]!){ nodes(ids:$ids){ ... on MediaImage { id fileStatus image{ url } } } }`,
    { ids: need.map((p) => p.id) }
  );
  let changed = false;
  for (const n of d.nodes) {
    const p = need.find((x) => x.id === n?.id);
    if (!p) continue;
    if (n.image?.url) { p.url = n.image.url; changed = true; } else if (n.fileStatus === 'FAILED') { p.failed = true; changed = true; }
  }
  return changed;
}

export async function deletePhotos(photos) {
  const ids = photos.map((p) => p.id).filter(Boolean);
  if (!ids.length) return;
  try { await gql(`mutation($ids:[ID!]!){ fileDelete(fileIds:$ids){ userErrors{ message } } }`, { ids }); }
  catch (e) { console.warn('Photo delete failed', config.shop, e.message); }
}

// Does this order exist (not cancelled) and contain this product? (for the Verified badge)
export async function orderHasProduct(orderName, productId) {
  const digits = String(orderName || '').replace(/\D/g, '');
  if (!digits) return false;
  const last = await gql('{ orders(first:1, sortKey:CREATED_AT, reverse:true){ nodes{ name } } }');
  const prefix = String(last.orders.nodes[0]?.name || '').replace(/\d+$/, '');
  for (const q of [...new Set([`name:${prefix}${digits}`, `name:${digits}`, `name:#${digits}`])]) {
    const d = await gql(
      `query($q:String!){ orders(first:5, query:$q){ nodes{ name cancelledAt lineItems(first:50){ nodes{ product{ id } } } } } }`,
      { q }
    );
    for (const o of d.orders.nodes) {
      if (o.cancelledAt || String(o.name).replace(/\D/g, '') !== digits) continue;
      if (o.lineItems.nodes.some((li) => li.product?.id === gid(productId))) return true;
    }
  }
  return false;
}

// All products of the store (for matching an uploaded reviews file to products)
export async function allProducts() {
  const out = [];
  let after = null;
  try {
    do {
      const d = await gql(
        `query($after:String){ products(first:250, after:$after){ pageInfo{ hasNextPage endCursor } nodes{ id title handle } } }`,
        { after }
      );
      for (const p of d.products.nodes) out.push({ id: p.id.split('/').pop(), title: p.title, handle: p.handle });
      after = d.products.pageInfo.hasNextPage ? d.products.pageInfo.endCursor : null;
    } while (after && out.length < 20000);
  } catch (e) {
    throw new Error(scopeError(e.message) ? SCOPE_HELP : e.message);
  }
  return out;
}

// ---------- Review popup (small card bottom-left on every page) ----------
// Saved in the shop's metafield store_reviews.popup, so the store shows it even while our server sleeps.
const noTags = (s) => String(s || '').replace(/</g, '‹').replace(/>/g, '›');
const short = (s, n) => { const t = noTags(s).replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1).trimEnd() + '…' : t; };

// The popup's look and behaviour live in the shop metafield store_reviews.popup_code, so changing the popup
// later needs only a new app deploy, not new code in the theme.
const POPUP_CODE = fs.readFileSync(new URL('./public/popup-code.html', import.meta.url), 'utf8');
export const POPUP_CODE_HASH = crypto.createHash('sha1').update(POPUP_CODE).digest('hex').slice(0, 10);

export async function syncPopup() {
  const set = current().settings.reviews || {};
  const min = [1, 2, 3, 4, 5].includes(Number(set.popupMin)) ? Number(set.popupMin) : 4;
  const recent = (await listReviews(config.shop, { status: 'published', limit: 400 }))
    .filter((r) => Number(r.rating) >= min && String(r.body || '').trim().length >= 3);
  // Reviews with photos first, then the newest
  const withPhoto = recent.filter((r) => r.photos.some((p) => p.url));
  const picked = [...withPhoto, ...recent.filter((r) => !withPhoto.includes(r))].slice(0, 30);
  const ids = [...new Set(picked.map((r) => r.productId))];
  const products = new Map();
  for (let i = 0; i < ids.length; i += 50) {
    const d = await gql(
      `query($ids:[ID!]!){ nodes(ids:$ids){ ... on Product { id title handle status featuredImage{ url } } } }`,
      { ids: ids.slice(i, i + 50).map(gid) }
    );
    for (const p of d.nodes) if (p?.id && p.status === 'ACTIVE') products.set(p.id.split('/').pop(), p);
  }
  const items = picked.filter((r) => products.has(r.productId)).map((r) => {
    const p = products.get(r.productId);
    return {
      name: short(r.name, 40), rating: Number(r.rating), body: short(r.body, 140),
      photo: r.photos.find((x) => x.url)?.url || '',
      product: short(p.title, 60), image: p.featuredImage?.url || '', url: `/products/${p.handle}`,
    };
  });
  const cfg = {
    delay: Math.min(60, Math.max(1, Number(set.popupDelay) || 6)),
    show: Math.min(60, Math.max(2, Number(set.popupShow) || 7)), gap: Math.min(300, Math.max(1, Number(set.popupGap) || 5)), min,
  };
  // Upsell blocks (bought together on product pages, cart upsell) ride on the same store code
  const shopInfo = (await gql('{ shop { id currencyFormats { moneyFormat } } }')).shop;
  const up = upsellCfg(current().settings.upsell);
  cfg.popup = Boolean(set.popup);
  cfg.money = String(shopInfo.currencyFormats?.moneyFormat || '{{amount}}').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/<[^>]*>/g, '').trim() || '{{amount}}';
  if (up) cfg.up = up;
  const value = { enabled: Boolean(set.popup) || Boolean(up), ...cfg, cfg, items };
  const shopId = shopInfo.id;
  const d = await gql(
    `mutation($m:[MetafieldsSetInput!]!){ metafieldsSet(metafields:$m){ userErrors{ message } } }`,
    { m: [
      { ownerId: shopId, namespace: NS, key: 'popup', type: 'json', value: JSON.stringify(value) },
      { ownerId: shopId, namespace: NS, key: 'popup_code', type: 'multi_line_text_field', value: POPUP_CODE },
    ] }
  );
  current().popupCode = POPUP_CODE_HASH;
  const errs = d.metafieldsSet.userErrors;
  if (errs.length) throw new Error(errs.map((e) => e.message).join('; '));
  return value;
}

// Settings for the "Frequently bought together" and cart upsell blocks, cleaned up for the store
export function upsellCfg(u = {}) {
  const part = (x = {}, title) => ({
    on: Boolean(x.on),
    title: short(x.title || title, 60),
    max: Math.min(6, Math.max(1, Number(x.max) || 3)),
    mode: x.mode === 'pick' ? 'pick' : 'auto',
    picks: (Array.isArray(x.picks) ? x.picks : []).map((p) => String(p.handle || '')).filter((h) => /^[\w-]+$/.test(h)).slice(0, 12),
  });
  const fbt = part(u.fbt, 'Frequently bought together');
  fbt.avoid = String(u.fbt?.avoid || '').split(',').map((w) => w.toLowerCase().replace(/[^a-z0-9]+/g, '')).filter((w) => w.length > 2).slice(0, 20);
  const cart = part(u.cart, 'Complete your routine');
  if (!fbt.on && !cart.on) return null;
  const color = /^#[0-9a-f]{6}$/i.test(u.color || '') ? u.color : '#1a1a1a';
  return { fbt, cart, color, btn: short(u.btn || 'Add selected to cart', 40) };
}

// Many review changes come in a row (bulk actions, uploads): rebuild the popup once, a few seconds after the last one
export function schedulePopup() {
  const ctx = current();
  clearTimeout(ctx.popupTimer);
  ctx.popupTimer = setTimeout(() => {
    runForShop(ctx, syncPopup).catch((e) => console.warn('Review popup not updated', ctx.shop, e.message));
  }, 4000);
}

// Copy this product's approved reviews into its metafields
export async function syncProduct(productId) {
  schedulePopup();
  const all = await listReviews(config.shop, { status: 'published', productId, limit: 5000 });
  for (const r of all.slice(0, KEEP)) {
    try { if (await resolvePhotos(r.photos)) await updateReview(config.shop, r.id, { photos: r.photos }); }
    catch (e) { console.warn('Photo links not ready', config.shop, r.id, e.message); }
  }
  const count = all.length;
  const avg = count ? all.reduce((s, r) => s + Number(r.rating), 0) / count : 0;
  const data = {
    count,
    avg: Math.round(avg * 10) / 10,
    showDate: Boolean(current().settings.reviews?.showDate),
    reviews: all.slice(0, KEEP).map((r) => ({
      name: r.name, rating: Number(r.rating), title: r.title, body: r.body,
      date: new Date(r.createdAt).toISOString().slice(0, 10),
      verified: r.verified, variant: r.variant,
      photos: r.photos.filter((p) => p.url).map((p) => p.url),
    })),
  };
  try {
    const d = await gql(
      `mutation($m:[MetafieldsSetInput!]!){ metafieldsSet(metafields:$m){ userErrors{ field message } } }`,
      { m: [{ ownerId: gid(productId), namespace: NS, key: 'data', type: 'json', value: JSON.stringify(data) }] }
    );
    const errs = d.metafieldsSet.userErrors;
    if (errs.length) throw new Error(errs.map((e) => e.message).join('; '));
  } catch (e) {
    throw new Error(scopeError(e.message) ? SCOPE_HELP : e.message);
  }
  // Shopify's standard rating fields: many themes use them to show stars on collection pages.
  // Another review app may own these, so problems here are ignored.
  try {
    if (count) {
      await gql(
        `mutation($m:[MetafieldsSetInput!]!){ metafieldsSet(metafields:$m){ userErrors{ message } } }`,
        { m: [
          { ownerId: gid(productId), namespace: 'reviews', key: 'rating', type: 'rating', value: JSON.stringify({ value: data.avg.toFixed(1), scale_min: '1.0', scale_max: '5.0' }) },
          { ownerId: gid(productId), namespace: 'reviews', key: 'rating_count', type: 'number_integer', value: String(count) },
        ] }
      );
    } else {
      await gql(
        `mutation($m:[MetafieldIdentifierInput!]!){ metafieldsDelete(metafields:$m){ userErrors{ message } } }`,
        { m: [{ ownerId: gid(productId), namespace: 'reviews', key: 'rating' }, { ownerId: gid(productId), namespace: 'reviews', key: 'rating_count' }] }
      );
    }
  } catch (e) { console.warn('Standard rating metafields not updated', config.shop, productId, e.message); }
  return data;
}

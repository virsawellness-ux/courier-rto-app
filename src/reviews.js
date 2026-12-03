// Product reviews: customers write them on the product page, the merchant approves them in the app,
// and approved reviews are copied into the product's metafields. The store's product page then shows
// them straight from Shopify (fast, works even while our free server is asleep, and Google can read them).
import { config, current } from './config.js';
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

// Copy this product's approved reviews into its metafields
export async function syncProduct(productId) {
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

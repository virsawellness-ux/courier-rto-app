// Product reviews: customers write them on the product page, the merchant approves them in the app,
// and approved reviews are copied into the product's metafields. The store's product page then shows
// them straight from Shopify (fast, works even while our free server is asleep, and Google can read them).
import { config } from './config.js';
import { gql } from './shopify.js';
import { listReviews } from './db.js';

export const NS = 'store_reviews'; // product.metafields.store_reviews.data
const KEEP = 100; // newest approved reviews copied to the product page

const gid = (id) => `gid://shopify/Product/${id}`;

export const SCOPE_HELP = 'Shopify did not allow the app to update products. Add the "write_products" permission to the app (Dev Dashboard > app > Versions > new version > Scopes), release it, then open the app in Shopify admin and approve the update.';
const scopeError = (msg) => /access denied|write_products|ACCESS_DENIED|not approved/i.test(msg);

// Product title + handle from Shopify (null if the product does not exist)
export async function productInfo(productId) {
  const d = await gql('query($id:ID!){ product(id:$id){ title handle } }', { id: gid(productId) });
  return d.product || null;
}

// Copy this product's approved reviews into its metafields
export async function syncProduct(productId) {
  const all = await listReviews(config.shop, { status: 'published', productId, limit: 5000 });
  const count = all.length;
  const avg = count ? all.reduce((s, r) => s + Number(r.rating), 0) / count : 0;
  const data = {
    count,
    avg: Math.round(avg * 10) / 10,
    reviews: all.slice(0, KEEP).map((r) => ({
      name: r.name, rating: Number(r.rating), title: r.title, body: r.body,
      date: new Date(r.createdAt).toISOString().slice(0, 10),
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

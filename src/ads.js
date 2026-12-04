// Meta (Facebook / Instagram) ads -> per product: ad spend, orders, delivered, returned, real ROAS.
// Read only: uses the official Meta Marketing API with a token the merchant pastes (permission ads_read).
// Nothing is ever changed in the ad account.
import { config, current } from './config.js';
import { gql, inRange } from './shopify.js';
import { allProducts } from './reviews.js';
import { getSnapshot, saveSnapshot } from './db.js';

// Saved copy of the Meta + Shopify data (Maps turned into lists so it can be stored)
const pack = (raw) => ({ ...raw, products: undefined, byP: [...raw.byP] });
const unpack = (d) => ({
  ...d, byP: new Map(d.byP),
  products: { list: d.list, index: productIndex(d.list), byId: new Map(d.list.map((p) => [p.id, p])), byHandle: new Map(d.list.map((p) => [p.handle.toLowerCase(), p])) },
});
// "Last N days" (same dates the page uses)
export const presetDates = (n) => [new Date(Date.now() - (n - 1) * 86400000).toISOString().slice(0, 10), new Date().toISOString().slice(0, 10)];
export const PRESETS = [7, 14, 30, 60];
const FRESH = 15 * 60 * 1000; // older than 15 min: show it at once, update it in the background

const GRAPH = `https://graph.facebook.com/${process.env.META_API_VERSION || 'v25.0'}`;

// "act_123", "123", "https://adsmanager...act=123" -> "act_123"
export function cleanAccounts(v) {
  return [...new Set(String(v || '').split(/[\s,;]+/).map((x) => (/(\d{5,})/.exec(x) || [])[1]).filter(Boolean))].slice(0, 10).map((x) => 'act_' + x);
}

function friendly(err) {
  const e = err?.error || err || {};
  if (e.code === 190) return 'Meta token is expired or wrong. Make a new token and paste it again.';
  if (e.code === 200 || e.code === 10 || /permission/i.test(e.message || '')) return 'This token cannot read this ad account. Give the system user access to the ad account and tick "ads_read" when making the token.';
  if (e.code === 100 && /does not exist|Unsupported get request/i.test(e.message || '')) return 'Ad account not found. Check the ad account ID (Ads Manager > account dropdown, the number).';
  if (e.code === 4 || e.code === 17 || e.code === 613 || e.code === 80004) return 'Meta says too many requests right now. Wait a few minutes and try again.';
  return `Meta error: ${e.message || JSON.stringify(e).slice(0, 200)}`;
}

async function graph(pathOrUrl, params = {}, token) {
  const url = new URL(pathOrUrl.startsWith('http') ? pathOrUrl : `${GRAPH}/${pathOrUrl}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, typeof v === 'string' ? v : JSON.stringify(v));
  if (!url.searchParams.has('access_token')) url.searchParams.set('access_token', token);
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, { headers: { Accept: 'application/json' } });
    const body = await res.json().catch(() => ({}));
    if (res.ok && !body.error) return body;
    if (attempt < 2 && [1, 2, 4, 17, 80004].includes(body.error?.code)) { await new Promise((r) => setTimeout(r, 3000 * (attempt + 1))); continue; }
    const err = new Error(friendly(body));
    err.meta = body.error;
    throw err;
  }
}

async function graphAll(path, params, token, max = 5000) {
  const out = [];
  let page = await graph(path, params, token);
  for (;;) {
    out.push(...(page.data || []));
    if (!page.paging?.next || out.length >= max) break;
    page = await graph(page.paging.next, {}, token);
  }
  return out;
}

// Check a token + accounts. -> [{ id, name, currency }]
export async function checkAccounts(token, accounts) {
  if (!token) throw new Error('Paste the Meta access token first.');
  if (!accounts.length) throw new Error('Enter your ad account ID (the number from Ads Manager).');
  const out = [];
  for (const id of accounts) {
    const a = await graph(id, { fields: 'name,currency,account_status' }, token);
    out.push({ id, name: a.name || id, currency: a.currency || '' });
  }
  return out;
}

const PURCHASE = ['omni_purchase', 'purchase', 'offsite_conversion.fb_pixel_purchase', 'onsite_web_purchase'];
const pick = (list) => {
  const m = new Map((list || []).map((a) => [a.action_type, Number(a.value) || 0]));
  for (const k of PURCHASE) if (m.has(k)) return m.get(k);
  return 0;
};

// Links in an ad: landing page URL(s) + URL parameters
function adLinks(ad) {
  const c = ad.creative || {};
  const s = c.object_story_spec || {};
  const links = [
    c.link_url, c.object_url, c.url_tags,
    s.link_data?.link, s.video_data?.call_to_action?.value?.link, s.template_data?.link,
    ...(s.link_data?.child_attachments || []).map((x) => x.link),
    ...(c.asset_feed_spec?.link_urls || []).flatMap((x) => [x.website_url, x.display_url]),
    // Ads made from an existing Facebook / Instagram post: the post's button link and attachments
    ad.post?.call_to_action?.value?.link,
    ...(ad.post?.attachments?.data || []).flatMap((a) => [a.unshimmed_url, a.url, ...(a.subattachments?.data || []).flatMap((x) => [x.unshimmed_url, x.url])]),
  ];
  return links.filter(Boolean).map(String);
}

async function adDetails(ids, token) {
  const out = new Map();
  // Try the full list of fields first; if Meta refuses one, ask again with fewer
  const tries = [
    'name,adset{name,destination_type},campaign{id,name,objective},creative{object_story_spec,asset_feed_spec,url_tags,link_url,object_url,effective_object_story_id,name,title,body}',
    'name,adset{name,destination_type},campaign{id,name,objective},creative{object_story_spec,asset_feed_spec,url_tags,effective_object_story_id}',
    'name,adset{name},campaign{id,name},creative{object_story_spec,url_tags}',
    'name,creative{object_story_spec}',
  ];
  let level = 0;
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    let d = null;
    while (!d && level < tries.length) {
      try { d = await graph('', { ids: chunk.join(','), fields: tries[level] }, token); }
      catch (e) { console.warn('Meta ad details:', e.message); level++; }
    }
    for (const [id, ad] of Object.entries(d || {})) out.set(id, ad);
  }
  // Ads made from existing posts: read the post's link (works only if Meta allows it; otherwise skipped)
  const posts = [...new Set([...out.values()].map((a) => !adLinks(a).some((l) => /^https?:/i.test(l)) && a.creative?.effective_object_story_id).filter(Boolean))];
  for (let i = 0; i < posts.length; i += 50) {
    try {
      const d = await graph('', { ids: posts.slice(i, i + 50).join(','), fields: 'call_to_action,attachments{url,unshimmed_url,subattachments{url,unshimmed_url}}' }, token);
      for (const a of out.values()) if (d[a.creative?.effective_object_story_id]) a.post = d[a.creative.effective_object_story_id];
    } catch { break; }
  }
  return out;
}

const norm = (s) => String(s || '').toLowerCase()
  .replace(/(\d+(?:\.\d+)?)\s*-?\s*(kg|kgs|g|gm|gms|gram|grams|ml|ltr|litre|liter|l|pcs|pc|caps|capsules)\b/g, (_m, n, u) => ` ${n}${({ kgs: 'kg', gm: 'g', gms: 'g', gram: 'g', grams: 'g', ltr: 'l', litre: 'l', liter: 'l', pc: 'pcs', caps: 'capsules' })[u] || u} `)
  .replace(/[^a-z0-9\u0600-\u06ff]+/g, ' ').replace(/\s+/g, ' ').trim();
const STOP = new Set(['the', 'and', 'for', 'with', 'of', 'in', 'pack', 'new', 'best', 'pure', 'natural', 'organic', 'free', 'buy', 'sale', 'offer', 'ad', 'ads', 'video', 'image', 'reel', 'copy', 'campaign', 'set', 'pk', 'pakistan']);
const words = (s) => norm(s).split(' ').filter((w) => (w.length >= 3 || /\d/.test(w)) && !STOP.has(w));

// Words of each product title, weighted: a word used by only one product counts most
export function productIndex(list) {
  const df = new Map();
  const tok = list.map((p) => [...new Set(words(p.title))]);
  for (const t of tok) for (const w of t) df.set(w, (df.get(w) || 0) + 1);
  const common = Math.max(3, list.length * 0.4);
  return list.map((p, i) => ({ p, words: tok[i].filter((w) => df.get(w) < common).map((w) => ({ w, wt: 1 / df.get(w), size: /\d/.test(w) })) }));
}

// Which product an ad is for: your own link > campaign link > product link in the ad > product name in the ad/campaign name
export function matchProduct(ad, links, products) {
  const own = links[`ad:${ad.id}`];
  if (own) return own === 'none' ? { id: 'none', by: 'you' } : { id: own, by: 'you' };
  const camp = links[`campaign:${ad.campaignId}`];
  if (camp) return camp === 'none' ? { id: 'none', by: 'campaign' } : { id: camp, by: 'campaign' };
  for (const l of ad.links) {
    const h = (/\/products\/([^/?#&\s]+)/i.exec(l) || [])[1];
    if (h) { const p = products.byHandle.get(decodeURIComponent(h).toLowerCase()); if (p) return { id: p.id, by: 'link' }; }
  }
  const names = ` ${norm(ad.name)} | ${norm(ad.adset)} | ${norm(ad.campaign)} `;
  let best = null;
  for (const p of products.list) {
    const t = norm(p.title);
    if (t.length >= 4 && names.includes(t) && (!best || t.length > norm(best.title).length)) best = p;
  }
  if (best) return { id: best.id, by: 'name' };
  // Product words in the ad / ad set / campaign name or the link (e.g. "Multigrain" -> Virsa Multigrain Flour)
  const have = new Set(words([ad.name, ad.adset, ad.campaign, ...ad.links.map((l) => l.replace(/^https?:\/\/[^/]+/i, ''))].join(' ')));
  let top = [];
  for (const x of products.index) {
    let score = 0, key = 0;
    for (const w of x.words) if (have.has(w.w)) { score += w.size ? w.wt * 0.5 : w.wt; if (!w.size) key++; }
    if (!key) continue; // a size like "5kg" alone is not enough
    if (!top.length || score > top[0].score + 1e-9) top = [{ x, score }];
    else if (Math.abs(score - top[0].score) < 1e-9) top.push({ x, score });
  }
  if (!top.length) return null;
  // Same score (e.g. "Multigrain" fits 2kg and 5kg): take the one with the most orders
  top.sort((a, b) => (products.orders.get(b.x.p.id) || 0) - (products.orders.get(a.x.p.id) || 0));
  return { id: top[0].x.p.id, by: top.length > 1 ? 'guess' : 'words' };
}

// Shopify orders in the date range, per product (from the start order onwards, like the rest of the app)
async function shopifyByProduct(from, to) {
  // Use the store's own time zone (e.g. +05:00 Pakistan) so a "day" matches Shopify's Orders page
  let tz = '';
  try {
    const off = String((await gql('{ shop { timezoneOffset } }')).shop.timezoneOffset || '');
    if (/^[+-]\d{4}$/.test(off)) tz = `${off.slice(0, 3)}:${off.slice(3)}`;
  } catch { /* fall back to Shopify's default */ }
  const parts = [];
  if (from) parts.push(tz ? `created_at:>='${from}T00:00:00${tz}'` : `created_at:>=${from}`);
  if (to) parts.push(tz ? `created_at:<='${to}T23:59:59${tz}'` : `created_at:<=${to}T23:59:59`);
  const q = parts.join(' AND ');
  const byP = new Map();
  let currency = '';
  const totals = { orders: 0, delivered: 0, returned: 0, cancelled: 0, pending: 0 };
  let after = null, n = 0;
  do {
    const d = await gql(
      `query($q:String!,$after:String){ orders(first:100, after:$after, query:$q, sortKey:CREATED_AT, reverse:true){
        pageInfo{ hasNextPage endCursor }
        nodes{ name tags cancelledAt fulfillments(first:3){ displayStatus }
          lineItems(first:30){ nodes{ quantity product{ id } variant{ id } discountedTotalSet{ shopMoney{ amount currencyCode } } } } } } }`,
      { q, after }
    );
    for (const o of d.orders.nodes) {
      if (!inRange(o.name)) continue;
      n++;
      const ret = o.tags.includes(config.returnTag);
      const del = !ret && (o.tags.includes(config.deliveredTag) || o.fulfillments.some((f) => f.displayStatus === 'DELIVERED'));
      const cancelled = !ret && !del && Boolean(o.cancelledAt);
      // Store totals count each order once (an order with 2 products is still 1 order)
      totals.orders++;
      if (del) totals.delivered++; else if (ret) totals.returned++; else if (cancelled) totals.cancelled++; else totals.pending++;
      const seen = new Set();
      const nProducts = new Set(o.lineItems.nodes.map((li) => li.product?.id).filter(Boolean)).size || 1;
      for (const li of o.lineItems.nodes) {
        const id = li.product?.id?.split('/').pop();
        if (!id) continue;
        const money = li.discountedTotalSet?.shopMoney || {};
        currency ||= money.currencyCode || '';
        const amt = Number(money.amount) || 0;
        const p = byP.get(id) || { orders: 0, delivered: 0, returned: 0, cancelled: 0, pending: 0, qty: 0, sales: 0, deliveredSales: 0, pendingSales: 0, deliveredQty: 0, delShare: 0, retShare: 0, variants: {} };
        p.qty += li.quantity; p.sales += amt;
        if (del) {
          p.deliveredSales += amt; p.deliveredQty += li.quantity;
          const v = li.variant?.id?.split('/').pop() || '';
          p.variants[v] ||= { qty: 0, sales: 0 };
          p.variants[v].qty += li.quantity; p.variants[v].sales += amt;
        }
        else if (!ret && !cancelled) p.pendingSales += amt;
        if (!seen.has(id)) {
          seen.add(id); p.orders++;
          // Courier charge of an order with several products is shared between them
          if (del) p.delShare += 1 / nProducts; else if (ret) p.retShare += 1 / nProducts;
          if (del) p.delivered++; else if (ret) p.returned++; else if (cancelled) p.cancelled++; else p.pending++;
        }
        byP.set(id, p);
      }
    }
    after = d.orders.pageInfo.hasNextPage ? d.orders.pageInfo.endCursor : null;
  } while (after && n < 20000);
  return { byP, currency, totals };
}

const r2 = (x) => Math.round(x * 100) / 100;

// Shopify "Cost per item" of every variant -> Map(variantId -> cost). Empty map if Shopify does not allow it.
// Fresh "Cost per item" for the sold variants (read on every report, so a cost saved in Shopify shows at once).
// Bundles (e.g. "Skin Care Duo") have no cost of their own: their cost = the cost of the items inside.
async function soldVariantCosts(ids) {
  const costs = new Map(), titles = new Map(), bundles = new Set(), deleted = new Set();
  const withParts = `nodes(ids:$ids){ ... on ProductVariant { id title inventoryItem{ unitCost{ amount } } requiresComponents
    productVariantComponents(first:10){ nodes{ quantity productVariant{ inventoryItem{ unitCost{ amount } } } } } } }`;
  const simple = `nodes(ids:$ids){ ... on ProductVariant { id title inventoryItem{ unitCost{ amount } } } }`;
  let fields = withParts, error = '';
  for (let i = 0; i < ids.length; i += 25) {
    const chunk = ids.slice(i, i + 25);
    let d;
    try { d = await gql(`query($ids:[ID!]!){ ${fields} }`, { ids: chunk.map((v) => `gid://shopify/ProductVariant/${v}`) }); }
    catch (e) {
      if (fields === withParts) { fields = simple; i -= 25; continue; }
      error = /access|scope|permission/i.test(e.message) ? 'Shopify did not allow reading "Cost per item". Type the cost per piece in the table instead.' : e.message.slice(0, 200);
      break;
    }
    d.nodes.forEach((n, k) => {
      const v = chunk[k];
      if (!n) { deleted.add(v); return; }
      titles.set(v, n.title);
      const own = Number(n.inventoryItem?.unitCost?.amount);
      if (own > 0) { costs.set(v, own); return; }
      const parts = n.productVariantComponents?.nodes || [];
      if (n.requiresComponents || parts.length) {
        bundles.add(v);
        const each = parts.map((c) => Number(c.productVariant?.inventoryItem?.unitCost?.amount) * (c.quantity || 1));
        if (parts.length && each.every((x) => x > 0)) costs.set(v, each.reduce((a, b) => a + b, 0));
      }
    });
  }
  return { costs, titles, bundles, deleted, error };
}


// Load fresh data for a preset ("Last 30 days") and save it. One at a time per store and preset.
export function refreshPreset(n) {
  const c = current();
  c.cache.presetJobs ||= new Map();
  if (c.cache.presetJobs.has(n)) return c.cache.presetJobs.get(n);
  const [from, to] = presetDates(n);
  const job = fetchRaw(c.settings.ads || {}, from, to)
    .then(async (raw) => { await saveSnapshot(c.shop, `ads:${n}`, pack(raw)); c.cache.ads?.clear(); return raw; })
    .finally(() => c.cache.presetJobs.delete(n));
  c.cache.presetJobs.set(n, job);
  return job;
}

export async function adsReport(from, to, refresh = false, preset = 0) {
  const ads = current().settings.ads || {};
  if (!ads.token || !ads.accounts?.length) return { connected: false };
  const cache = current().cache;
  cache.ads ||= new Map();
  let raw = null, savedAt = Date.now(), updating = false;
  if (PRESETS.includes(preset)) {
    // Saved copy: open at once. If it is old, update it in the background.
    const snap = refresh ? null : await getSnapshot(current().shop, `ads:${preset}`).catch(() => null);
    if (snap) {
      raw = unpack(snap.data); savedAt = snap.at;
      if (Date.now() - snap.at > FRESH || raw.until !== presetDates(preset)[1]) {
        updating = true;
        refreshPreset(preset).catch((e) => console.warn('Ads refresh failed', current().shop, e.message));
      }
    } else {
      raw = await refreshPreset(preset);
    }
  } else {
    let hit = cache.ads.get(`${from}|${to}|`);
    if (refresh || !hit || Date.now() - hit.at > 10 * 60 * 1000) {
      const promise = fetchRaw(ads, from, to);
      hit = { at: Date.now(), promise };
      cache.ads.set(`${from}|${to}|`, hit);
      promise.catch(() => cache.ads.delete(`${from}|${to}|`));
    }
    raw = await hit.promise;
    savedAt = hit.at;
  }
  const ids = [...new Set([...raw.byP.values()].flatMap((p) => Object.keys(p.variants)).filter(Boolean))];
  const vc = await soldVariantCosts(ids);
  const out = compute({ ...raw, variantCosts: vc.costs, variantTitles: vc.titles, bundles: vc.bundles, deletedVariants: vc.deleted, costError: vc.error }, ads.links || {}, ads);
  return { ...out, savedAt, updating };
}

export function clearAdsCache() { current().cache.ads?.clear(); }

async function fetchRaw(settings, from, to) {
  const today = new Date().toISOString().slice(0, 10);
  const since = /^\d{4}-\d{2}-\d{2}$/.test(from) ? from : new Date(Date.now() - 6 * 86400000).toISOString().slice(0, 10);
  const until = /^\d{4}-\d{2}-\d{2}$/.test(to) ? to : today;
  const token = settings.token;

  // 1. Ad spend per ad (Meta)
  const rows = [];
  const accounts = [];
  for (const acc of settings.accounts) {
    const info = await graph(acc, { fields: 'name,currency' }, token);
    accounts.push({ id: acc, name: info.name, currency: info.currency });
    const ins = await graphAll(`${acc}/insights`, {
      level: 'ad', time_range: { since, until }, limit: '500',
      fields: 'ad_id,ad_name,adset_name,campaign_id,campaign_name,spend,impressions,clicks,actions,action_values',
    }, token);
    for (const r of ins) {
      rows.push({
        id: r.ad_id, name: r.ad_name, adset: r.adset_name, campaignId: r.campaign_id, campaign: r.campaign_name, account: acc,
        spend: Number(r.spend) || 0, impressions: Number(r.impressions) || 0, clicks: Number(r.clicks) || 0,
        metaPurchases: pick(r.actions), metaValue: pick(r.action_values), links: [],
      });
    }
  }
  const details = await adDetails(rows.filter((r) => r.spend > 0).map((r) => r.id), token);
  for (const r of rows) {
    const a = details.get(r.id) || {};
    r.links = adLinks(a);
    // WhatsApp / Messenger / Instagram DM ads (no product link)
    const s = a.creative?.object_story_spec || {};
    const cta = JSON.stringify([s.link_data?.call_to_action, s.video_data?.call_to_action]);
    r.messaging = /MESSENGER|WHATSAPP|INSTAGRAM_DIRECT|MESSAGING/i.test(a.adset?.destination_type || '') || /MESSAGES/i.test(a.campaign?.objective || '') || /WHATSAPP_MESSAGE|MESSAGE_PAGE|SEND_MESSAGE/i.test(cta);
  }

  // 2. Products + orders (Shopify)
  const list = await allProducts();
  const products = { list, index: productIndex(list), byId: new Map(list.map((p) => [p.id, p])), byHandle: new Map(list.map((p) => [p.handle.toLowerCase(), p])) };
  const { byP, currency: shopCurrency, totals: orderTotals } = await shopifyByProduct(since, until);
  return { since, until, accounts, rows, list, products, byP, shopCurrency, orderTotals };
}

function compute(raw, links, settings = {}) {
  const manual = settings.costs || {};
  const fees = { delivery: Number(settings.fees?.delivery) || 0, ret: Number(settings.fees?.ret) || 0, codPct: Number(settings.fees?.codPct) || 0 };
  const { since, until, accounts, list, products, byP, shopCurrency } = raw;
  const rows = raw.rows.map((r) => ({ ...r }));
  products.orders ||= new Map([...byP].map(([id, x]) => [id, x.orders]));
  // 3. Ad -> product
  const per = new Map();
  const blank = (id, title, handle) => ({ id, title, handle, spend: 0, ads: 0, metaPurchases: 0, metaValue: 0, orders: 0, delivered: 0, returned: 0, cancelled: 0, pending: 0, qty: 0, sales: 0, deliveredSales: 0, pendingSales: 0, deliveredQty: 0, delShare: 0, retShare: 0, variants: {} });
  for (const r of rows) {
    const m = matchProduct(r, links, products);
    const p = m && m.id !== 'none' ? products.byId.get(m.id) : null;
    r.productId = p ? p.id : m?.id === 'none' ? 'none' : '';
    r.productTitle = p ? p.title : '';
    r.matchedBy = p || m?.id === 'none' ? m.by : '';
    if (!p && !m && r.messaging) r.matchedBy = 'message';
    const key = p ? p.id : r.messaging && !m ? '__msg' : '';
    if (!per.has(key)) per.set(key, p ? blank(p.id, p.title, p.handle) : key === '__msg' ? { ...blank('', 'Message ads (WhatsApp / Messenger)', ''), kind: 'message' } : blank('', 'Ads not linked to a product', ''));
    const x = per.get(key);
    x.spend += r.spend; x.ads += r.spend > 0 ? 1 : 0; x.metaPurchases += r.metaPurchases; x.metaValue += r.metaValue;
  }
  for (const [id, s] of byP) {
    const p = products.byId.get(id);
    if (!per.has(id)) per.set(id, blank(id, p?.title || `Product ${id}`, p?.handle || ''));
    Object.assign(per.get(id), s);
  }

  // 4. Numbers per product
  const out = [];
  for (const x of per.values()) {
    if (!x.spend && !x.orders) continue;
    const finished = x.delivered + x.returned;
    x.deliveryRate = finished ? x.delivered / finished : null;
    x.roas = x.spend ? x.sales / x.spend : null;
    x.realRoas = x.spend ? x.deliveredSales / x.spend : null;
    // If the parcels still on the way are delivered at this product's own delivery rate
    x.expectedRoas = x.spend && x.deliveryRate != null ? (x.deliveredSales + x.pendingSales * x.deliveryRate) / x.spend : null;
    x.costPerDelivered = x.delivered && x.spend ? x.spend / x.delivered : null;
    x.metaRoas = x.spend ? x.metaValue / x.spend : null;
    // Profit = delivered sales - product cost (delivered pieces) - ad spend - courier charges - COD fee
    // Each size / variant uses its OWN cost (no averages): your typed cost for that variant, else Shopify "Cost per item"
    let missing = false;
    x.productCost = 0;
    x.breakdown = [];
    for (const [v, d] of Object.entries(x.variants)) {
      const mine = Number(manual['v:' + v]) || Number(manual[x.id]) || 0;
      const shop = raw.variantCosts?.get(v);
      const cost = mine > 0 ? mine : shop ?? null;
      if (cost == null) missing = true; else x.productCost += cost * d.qty;
      x.breakdown.push({ id: v, variant: raw.variantTitles?.get(v) || (raw.deletedVariants?.has(v) ? 'Deleted variant (old orders)' : 'Other variant'), bundle: Boolean(raw.bundles?.has(v)), qty: d.qty, sales: r2(d.sales), cost, costFrom: mine > 0 ? 'you' : shop != null ? 'shopify' : '', shopifyCost: shop ?? null, productCost: cost == null ? null : r2(cost * d.qty) });
    }
    x.breakdown.sort((a, b) => b.qty - a.qty);
    const single = x.breakdown.length === 1 ? x.breakdown[0] : null;
    x.unitCost = single ? single.cost : null;
    x.costFrom = single ? single.costFrom : '';
    x.costMissing = Boolean(x.id) && missing && x.deliveredQty > 0;
    x.courierCost = x.delShare * fees.delivery + x.retShare * fees.ret + x.deliveredSales * fees.codPct / 100;
    x.profit = x.deliveredSales - x.productCost - x.spend - x.courierCost;
    x.profitPerDelivered = x.delivered ? x.profit / x.delivered : null;
    x.margin = x.deliveredSales ? Math.round((x.profit / x.deliveredSales) * 1000) / 10 : null;
    delete x.variants; delete x.delShare; delete x.retShare;
    for (const k of ['unitCost', 'productCost', 'courierCost', 'profit', 'profitPerDelivered', 'spend', 'sales', 'deliveredSales', 'pendingSales', 'metaValue', 'roas', 'realRoas', 'expectedRoas', 'costPerDelivered', 'metaRoas']) if (x[k] != null) x[k] = r2(x[k]);
    x.deliveryRate = x.deliveryRate == null ? null : Math.round(x.deliveryRate * 1000) / 10;
    out.push(x);
  }
  out.sort((a, b) => b.spend - a.spend || b.orders - a.orders);

  const sum = (k) => r2(out.reduce((s, x) => s + (x[k] || 0), 0));
  const t = { spend: sum('spend'), orders: sum('orders'), delivered: sum('delivered'), returned: sum('returned'), pending: sum('pending'), cancelled: sum('cancelled'), sales: sum('sales'), deliveredSales: sum('deliveredSales'), pendingSales: sum('pendingSales'), metaValue: sum('metaValue'), productCost: sum('productCost'), courierCost: sum('courierCost'), profit: sum('profit') };
  t.margin = t.deliveredSales ? Math.round((t.profit / t.deliveredSales) * 1000) / 10 : null;
  t.costMissing = out.filter((x) => x.costMissing).length;
  Object.assign(t, raw.orderTotals || {});
  const fin = t.delivered + t.returned;
  t.deliveryRate = fin ? Math.round((t.delivered / fin) * 1000) / 10 : null;
  t.realRoas = t.spend ? r2(t.deliveredSales / t.spend) : null;
  t.roas = t.spend ? r2(t.sales / t.spend) : null;
  t.metaRoas = t.spend ? r2(t.metaValue / t.spend) : null;
  t.expectedRoas = t.spend && fin ? r2((t.deliveredSales + t.pendingSales * (t.delivered / fin)) / t.spend) : null;

  const adCurrency = [...new Set(accounts.map((a) => a.currency).filter(Boolean))].join(', ');
  return {
    connected: true, from: since, to: until, accounts, adCurrency, shopCurrency,
    currencyWarning: adCurrency && shopCurrency && adCurrency !== shopCurrency ? `Ad account currency is ${adCurrency} but the store sells in ${shopCurrency}. ROAS will be wrong until both are the same.` : '',
    totals: t, products: out, fees, costError: raw.costError || '',
    ads: rows.filter((r) => r.spend > 0).sort((a, b) => b.spend - a.spend).map(({ links: l, ...r }) => ({ ...r, spend: r2(r.spend), link: l.find((x) => /^https?:/.test(x)) || '' })),
    links,
    withLink: rows.filter((r) => r.spend > 0 && r.links.some((l) => /^https?:/i.test(l))).length,
    productList: list.map((p) => ({ id: p.id, title: p.title })).sort((a, b) => a.title.localeCompare(b.title)),
  };
}

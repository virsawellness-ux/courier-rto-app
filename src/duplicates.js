// Double orders: the same customer (same phone, email, or name + address) placing more than one order
// in the chosen days. Read only: nothing is saved and nothing is changed in Shopify.
import { gql } from './shopify.js';
import { courierFromNumber } from './couriers.js';

const COURIER_NAMES = { mnp: 'M&P', postex: 'PostEx', dex: 'DEX' };
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
// Pakistani numbers: +92 300 1234567 / 0300-1234567 / 3001234567 -> last 10 digits
const phoneKey = (p) => { const d = String(p || '').replace(/\D/g, ''); return d.length >= 7 ? d.slice(-10) : ''; };

function courierName(company, tn) {
  const c = String(company || '').toLowerCase();
  if (/m\s*&\s*p|mnp|m-p|mulphilog|muller/.test(c)) return 'M&P';
  if (/postex/.test(c)) return 'PostEx';
  if (/dex|daraz/.test(c)) return 'DEX';
  return COURIER_NAMES[courierFromNumber(tn)] || company || '';
}

export async function duplicateOrders({ days, from, to, includeCancelled }) {
  const dayRe = /^\d{4}-\d{2}-\d{2}$/;
  let since, until = '';
  if (dayRe.test(from || '') || dayRe.test(to || '')) {
    since = dayRe.test(from || '') ? from : new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
    until = dayRe.test(to || '') ? to : '';
  } else {
    const n = Math.min(90, Math.max(1, Number(days) || 3));
    since = new Date(Date.now() - n * 86400000).toISOString().slice(0, 19) + 'Z';
  }
  const parts = [`created_at:>='${since}'`];
  if (until) parts.push(`created_at:<='${until}T23:59:59'`);
  if (!includeCancelled) parts.push('-status:cancelled');
  const q = parts.join(' AND ');

  const orders = [];
  let after = null;
  do {
    const d = await gql(
      `query($q:String!,$after:String){ orders(first:50, after:$after, query:$q, sortKey:CREATED_AT, reverse:true){
        pageInfo{ hasNextPage endCursor }
        nodes{ id name createdAt cancelledAt email phone displayFulfillmentStatus displayFinancialStatus
          totalPriceSet{ shopMoney{ amount currencyCode } }
          shippingAddress{ name phone address1 city }
          lineItems(first:5){ nodes{ title quantity } }
          fulfillments(first:2){ trackingInfo(first:1){ number company } }
        } } }`,
      { q, after }
    );
    orders.push(...d.orders.nodes);
    after = d.orders.pageInfo.hasNextPage ? d.orders.pageInfo.endCursor : null;
  } while (after && orders.length < 5000);

  // Join orders that share any key (phone, email, name+address) into one customer group
  const parent = orders.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const seen = new Map();
  const why = orders.map(() => new Set());
  orders.forEach((o, i) => {
    const a = o.shippingAddress || {};
    const keys = [];
    const ph = phoneKey(a.phone) || phoneKey(o.phone);
    if (ph) keys.push(['Phone', 'p:' + ph]);
    const ph2 = phoneKey(o.phone);
    if (ph2 && ph2 !== ph) keys.push(['Phone', 'p:' + ph2]);
    if (o.email) keys.push(['Email', 'e:' + String(o.email).trim().toLowerCase()]);
    const nm = norm(a.name), ad = norm(a.address1);
    if (nm && ad.length >= 5) keys.push(['Name + address', 'a:' + nm + '|' + ad + '|' + norm(a.city)]);
    for (const [label, k] of keys) {
      if (seen.has(k)) {
        const j = seen.get(k);
        parent[find(i)] = find(j);
        why[i].add(label); why[j].add(label);
      } else seen.set(k, i);
    }
  });
  const groups = new Map();
  orders.forEach((o, i) => { const r = find(i); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(i); });

  const out = [];
  for (const idx of groups.values()) {
    if (idx.length < 2) continue;
    const list = idx.map((i) => {
      const o = orders[i], a = o.shippingAddress || {};
      const t = o.fulfillments.flatMap((f) => f.trackingInfo).find((x) => x.number) || {};
      return {
        order: o.name, createdAt: o.createdAt, cancelled: Boolean(o.cancelledAt),
        name: a.name || '', phone: a.phone || o.phone || '', email: o.email || '',
        address: [a.address1, a.city].filter(Boolean).join(', '),
        total: o.totalPriceSet?.shopMoney?.amount || '', currency: o.totalPriceSet?.shopMoney?.currencyCode || '',
        fulfillment: o.displayFulfillmentStatus, payment: o.displayFinancialStatus,
        tracking: t.number || '', courier: t.number ? courierName(t.company, t.number) : '',
        items: o.lineItems.nodes.map((l) => ({ product: l.title, qty: l.quantity })),
      };
    }).sort((x, y) => String(x.createdAt).localeCompare(String(y.createdAt)));
    const match = [...new Set(idx.flatMap((i) => [...why[i]]))];
    out.push({ customer: list[list.length - 1].name || list[0].phone || list[0].email, phone: list.find((x) => x.phone)?.phone || '', match, orders: list, last: list[list.length - 1].createdAt });
  }
  out.sort((a, b) => String(b.last).localeCompare(String(a.last)));
  // Shopify hides phone/email/address when the app has no "protected customer data" access
  const hidden = orders.length > 0 && orders.every((o) => !o.email && !o.phone && !o.shippingAddress?.phone && !o.shippingAddress?.address1);
  if (hidden) throw new Error('protected customer data');
  return { since: String(since).slice(0, 10), until, checked: orders.length, groups: out };
}

// Turn Shopify's "protected customer data" error into simple steps
export function explainError(msg) {
  if (/protected customer data|not approved to access|access denied.*(customer|phone|email|shippingAddress)|ACCESS_DENIED/i.test(msg)) {
    return 'Shopify is not letting this app read customer name/phone/address yet. Fix (one time, free): open dev.shopify.com > your app > API access requests (or "Protected customer data access") > Request access > tick Name, Email, Phone, Address > give the reason "App functionality" > Save. Then open the app again.';
  }
  return msg;
}

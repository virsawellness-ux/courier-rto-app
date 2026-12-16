// Dispatch summary: for orders placed in a date range, how many are booked with a courier,
// how many the courier has picked up (dispatched) and how many are still waiting.
import { config, current } from './config.js';
import { gql, courierName } from './shopify.js';
import { trackAny, humanizeStatus, isDeliveredStatus, isReturnStatus } from './couriers.js';
import { dexStatuses } from './dexhook.js';
import { getState } from './sync.js';

// Courier status that means the parcel is booked but the courier has NOT picked it up yet
const NOT_PICKED = /merchant'?s? (warehouse|location)|un-?booked|\bbooked\b|booking|ready (to|for) (ship|pick)|pending (pick|collection)|pick ?-?up (pending|failed|scheduled|requested|request|cancel)|awaiting (pick|collection)|not (yet )?picked|order (created|placed|received|confirmed|info received)|^(created|new|pending|open|confirmed|packed|expired)$|data received|information received|info received|manifest|label (printed|created)|un-?assigned|shipment created|consignment created|to be picked/i;
// Shopify's own fulfillment status that already means the parcel left the store
const SHOP_MOVING = new Set(['IN_TRANSIT', 'OUT_FOR_DELIVERY', 'ATTEMPTED_DELIVERY', 'DELIVERED', 'FAILURE', 'READY_FOR_PICKUP', 'PICKED_UP', 'CARRIER_PICKED_UP']);

export const notPicked = (status) => NOT_PICKED.test(String(status || '').trim());

// Live courier answers for parcels whose status we don't know yet (kept 30 min)
function trackCache() {
  const c = current().cache;
  c.dispatchTrack ||= new Map();
  return c.dispatchTrack;
}

async function liveStatus(company, tn) {
  const cache = trackCache();
  const key = String(tn).trim().toUpperCase();
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 30 * 60 * 1000) return hit.status;
  const r = await trackAny(company, tn).catch(() => ({ status: '' }));
  const status = r.status || '';
  if (status || !r.temporary) cache.set(key, { at: Date.now(), status });
  if (cache.size > 5000) cache.clear();
  return status;
}

async function shopTz() {
  const c = current().cache;
  if (c.tz !== undefined) return c.tz;
  let tz = '';
  try {
    const off = String((await gql('{ shop { timezoneOffset } }')).shop.timezoneOffset || '');
    if (/^[+-]\d{4}$/.test(off)) tz = `${off.slice(0, 3)}:${off.slice(3)}`;
  } catch { /* Shopify default */ }
  c.tz = tz;
  return tz;
}

const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '');

export function dispatchSummary(from, to, { fresh = false } = {}) {
  const cache = current().cache;
  cache.dispatch ||= new Map();
  const key = `${from}|${to}`;
  const hit = cache.dispatch.get(key);
  if (!fresh && hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.promise;
  const promise = build(from, to);
  cache.dispatch.set(key, { at: Date.now(), promise });
  promise.catch(() => cache.dispatch.delete(key));
  if (cache.dispatch.size > 30) cache.dispatch.delete(cache.dispatch.keys().next().value);
  return promise;
}

async function build(from, to) {
  const tz = await shopTz();
  const parts = [];
  if (isDate(from)) parts.push(tz ? `created_at:>='${from}T00:00:00${tz}'` : `created_at:>=${from}`);
  if (isDate(to)) parts.push(tz ? `created_at:<='${to}T23:59:59${tz}'` : `created_at:<=${to}T23:59:59`);
  const q = parts.join(' AND ');

  const raw = [];
  let after = null;
  do {
    const d = await gql(
      `query($q:String!,$after:String){ orders(first:100, after:$after, query:$q, sortKey:CREATED_AT, reverse:true){
        pageInfo{ hasNextPage endCursor }
        nodes{ id name createdAt cancelledAt tags displayFulfillmentStatus
          fulfillments(first:5){ createdAt displayStatus trackingInfo(first:3){ number company } } } } }`,
      { q, after }
    );
    raw.push(...d.orders.nodes);
    after = d.orders.pageInfo.hasNextPage ? d.orders.pageInfo.endCursor : null;
  } while (after && raw.length < 20000);

  const known = getState().orders; // statuses from the hourly check
  const pushed = await dexStatuses().catch(() => new Map()); // DEX webhook
  const rows = [];
  const toTrack = [];
  let cancelled = 0;
  for (const o of raw) {
    if (o.cancelledAt) { cancelled++; continue; }
    const f = o.fulfillments.filter((x) => x.displayStatus !== 'CANCELED');
    const t = f.flatMap((x) => x.trackingInfo).find((x) => x.number) || f.flatMap((x) => x.trackingInfo)[0] || {};
    const row = {
      order: o.name, createdAt: o.createdAt, bookedAt: f[0]?.createdAt || '',
      tracking: t.number || '', courier: f.length ? courierName(t.company, o.tags, t.number) : '', status: '', stage: '',
    };
    if (!f.length) { row.stage = 'unbooked'; row.status = o.displayFulfillmentStatus === 'PARTIALLY_FULFILLED' ? 'Partly fulfilled' : 'Not booked'; rows.push(row); continue; }
    const tagged = o.tags.includes(config.deliveredTag) ? 'Delivered' : o.tags.includes(config.returnTag) ? 'Returned' : '';
    const shopSt = f.map((x) => x.displayStatus).find((s) => SHOP_MOVING.has(s));
    const mem = known.get(o.id)?.status || '';
    const dex = t.number ? pushed.get(String(t.number).trim().toUpperCase())?.status : '';
    row.status = tagged || mem || (dex ? humanizeStatus(dex) : '') || '';
    if (tagged) row.stage = 'dispatched';
    else if (row.status) row.stage = notPicked(row.status) ? 'waiting' : 'dispatched';
    else if (shopSt) { row.stage = 'dispatched'; row.status = shopSt.replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()); }
    else if (t.number) toTrack.push(row);
    else { row.stage = 'waiting'; row.status = 'No tracking number'; }
    rows.push(row);
  }

  // Ask the courier for booked parcels we know nothing about yet (a few at a time)
  const companyOf = new Map(raw.map((o) => [o.name, o.fulfillments.flatMap((x) => x.trackingInfo).find((x) => x.number)?.company || '']));
  const LIMIT = 400;
  let unknown = 0;
  const queue = toTrack.slice(0, LIMIT);
  await Promise.all(Array.from({ length: 6 }, async () => {
    for (let r; (r = queue.shift());) {
      r.status = await liveStatus(companyOf.get(r.order), r.tracking);
      if (r.status) r.stage = notPicked(r.status) ? 'waiting' : 'dispatched';
    }
  }));
  for (const r of toTrack) {
    if (!r.stage) { r.stage = 'waiting'; r.status = r.status || 'Status not known yet'; r.unknown = true; unknown++; }
  }

  // Count
  const byCourier = new Map();
  const count = { total: rows.length, booked: 0, dispatched: 0, waiting: 0, unbooked: 0, delivered: 0, returned: 0 };
  for (const r of rows) {
    r.days = Math.max(0, Math.floor((Date.now() - Date.parse(r.bookedAt || r.createdAt)) / 86400000));
    if (r.stage === 'unbooked') { count.unbooked++; continue; }
    count.booked++;
    count[r.stage]++;
    if (isDeliveredStatus(r.status)) count.delivered++;
    else if (isReturnStatus(r.status)) count.returned++;
    const c = byCourier.get(r.courier) || { courier: r.courier || 'Other', booked: 0, dispatched: 0, waiting: 0 };
    c.booked++; c[r.stage]++;
    byCourier.set(r.courier, c);
  }
  return {
    from, to, at: new Date().toISOString(), cancelled, unknown, ...count,
    pending: count.waiting + count.unbooked,
    couriers: [...byCourier.values()].sort((a, b) => b.booked - a.booked),
    orders: rows.map(({ order, createdAt, bookedAt, tracking, courier, status, stage, days, unknown: u }) => ({ order, date: createdAt.slice(0, 10), bookedAt: String(bookedAt).slice(0, 10), tracking, courier, status, stage, days, unknown: Boolean(u) })),
  };
}

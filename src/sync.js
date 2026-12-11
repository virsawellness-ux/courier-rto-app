import { config, COURIER_INFO } from './config.js';
import { listCandidateOrders, markReturned, markDelivered, fixReturnedShipping, clearReportCache } from './shopify.js';
import { trackAny, isReturnStatus, isDeliveredStatus, humanizeStatus, adviceFromRaw, postexAdvice } from './couriers.js';
import { dexStatuses } from './dexhook.js';
const getName = (k) => COURIER_INFO[k]?.name;

// Each store has its own status, log and order list (kept in memory)
const states = new Map();
export function getState(shop = config.shop) {
  if (!states.has(shop)) states.set(shop, { running: false, lastRun: null, lastSummary: null, log: [], orders: new Map() });
  return states.get(shop);
}
export const dropState = (shop) => states.delete(shop);

// Latest courier status of every checked order (for display only)
function remember(o, t, r, action) {
  const state = getState();
  const prev = state.orders.get(o.id) || {};
  if (!r.status && prev.status && (r.temporary || r.skipped)) return; // courier busy / no API: keep the last known status
  state.orders.set(o.id, {
    order: o.name, createdAt: o.createdAt, bookedAt: t.fulfillment?.createdAt || prev.bookedAt || '', tracking: t.number,
    courier: r.courier || t.company || '', status: r.status || '', error: r.error && !r.status ? r.error : '',
    isReturn: isReturnStatus(r.status), isDelivered: isDeliveredStatus(r.status), action: action ?? prev.action ?? '',
    // re-attempt advice an agent gave in the courier portal (kept once seen)
    advice: r.advice || (r.raw && adviceFromRaw(r.raw)) || (prev.tracking === t.number ? prev.advice : null) || null,
    checkedAt: new Date().toISOString(),
  });
}

function log(entry) {
  const state = getState();
  state.log.unshift({ at: new Date().toISOString(), ...entry });
  state.log = state.log.slice(0, 300);
  console.log(JSON.stringify({ shop: config.shop, ...entry }));
}

const tracksOf = (o) =>
  o.fulfillments.flatMap((f) => f.trackingInfo.map((t) => ({ ...t, fulfillment: f }))).filter((t) => t.number);

// Apply one courier status to one Shopify order (delivered / returned / nothing)
async function applyStatus(o, t, r, summary) {
  remember(o, t, r);
  const base = { order: o.name, tracking: t.number, courier: r.courier, status: r.status };
  try {
    if (isDeliveredStatus(r.status) && config.markDelivered) {
      const res = await markDelivered(o, t.fulfillment, { courier: r.courier, status: r.status });
      summary.delivered++;
      remember(o, t, r, res.action);
      log({ ...base, ...res });
    } else if (isReturnStatus(r.status)) {
      const res = await markReturned(o.id, { courier: r.courier, tracking: t.number, status: r.status });
      summary.returned++;
      remember(o, t, r, res.action);
      log({ ...base, ...res });
    }
  } catch (e) {
    summary.errors++;
    remember(o, t, r, 'error: ' + e.message);
    log({ ...base, error: e.message });
  }
}

async function guarded(fn) {
  const state = getState();
  if (state.running) return { skipped: 'already running' };
  state.running = true;
  const summary = { checked: 0, returned: 0, delivered: 0, errors: 0, dryRun: config.dryRun };
  try {
    await fn(summary);
    for (const r of await fixReturnedShipping()) {
      if (r.error) summary.errors++;
      log(r);
    }
  } catch (e) {
    summary.errors++;
    log({ error: e.message });
  } finally {
    state.running = false;
    state.cand = null; // order list changed: DEX webhook reloads it
    if (summary.returned || summary.delivered) clearReportCache();
    state.lastRun = new Date().toISOString();
    state.lastSummary = summary;
  }
  return summary;
}

// Automatic check: ask each courier's API
export function runSync() {
  return guarded(async (summary) => {
    summary.retryLater = 0;
    const down = new Set();      // couriers whose server is down in this run
    const tempInARow = {};       // courier key -> busy/slow answers in a row
    const tempCount = {};        // courier name -> parcels left for next run
    const pushed = await dexStatuses().catch(() => new Map()); // statuses DEX sent us (webhook)
    for (const o of await listCandidateOrders()) {
      for (const t of tracksOf(o)) {
        summary.checked++;
        const saved = pushed.get(String(t.number).trim().toUpperCase());
        let r = await trackAny(t.company, t.number, down);
        if (!r.status && saved) r = { courier: 'DEX', status: humanizeStatus(saved.status) };
        if (r.status && /postex/i.test(r.courier || '') && !isReturnStatus(r.status) && !isDeliveredStatus(r.status)) {
          // PostEx keeps shipper advice in a separate list: ask for it while the parcel is still on the way
          r.advice = (r.raw && adviceFromRaw(r.raw)) || await postexAdvice(t.number).catch(() => null);
        }
        if (r.status) {
          if (r.courier) for (const [k, n] of Object.entries(tempInARow)) if (n && getName(k) === r.courier) tempInARow[k] = 0;
          await applyStatus(o, t, r, summary);
          break; // one status per order
        }
        if (r.temporary) {
          // Courier server slow/busy: not an error, this parcel is checked again next run
          summary.retryLater++;
          tempCount[r.courier || t.company] = (tempCount[r.courier || t.company] || 0) + 1;
          if (r.courierKey && !down.has(r.courierKey) && (tempInARow[r.courierKey] = (tempInARow[r.courierKey] || 0) + 1) >= 3) down.add(r.courierKey);
          remember(o, t, r);
          continue;
        }
        if (r.error && !r.skipped) { summary.errors++; log({ order: o.name, tracking: t.number, courier: r.courier || t.company, error: r.error }); }
        remember(o, t, r);
      }
    }
    // One grey line per courier instead of many red errors
    for (const [name, n] of Object.entries(tempCount)) {
      log({ courier: name, note: `${name} server was slow or busy. ${n} parcel${n > 1 ? 's' : ''} will be checked again on the next run (nothing changed in Shopify).` });
    }
  });
}

// CSV upload: rows of { tracking, status } from a courier report (e.g. DEX portal export)
export function runImport(rows, courierName = 'CSV') {
  return guarded(async (summary) => {
    const byTn = new Map();
    for (const r of rows) {
      const tn = String(r.tracking || '').trim();
      if (tn && r.status) byTn.set(tn.toUpperCase(), String(r.status).trim());
    }
    summary.rows = byTn.size;
    summary.notFound = 0;
    const seen = new Set();
    for (const o of await listCandidateOrders()) {
      for (const t of tracksOf(o)) {
        const status = byTn.get(String(t.number).trim().toUpperCase());
        if (!status) continue;
        seen.add(String(t.number).trim().toUpperCase());
        summary.checked++;
        await applyStatus(o, t, { courier: courierName, status }, summary);
        break;
      }
    }
    summary.notFound = byTn.size - seen.size;
  });
}

// ---------- DEX webhook: one status update pushed by DEX ----------
const CAND_TTL = 10 * 60 * 1000;
async function candidates(force = false) {
  const state = getState();
  const c = state.cand;
  if (c && !force && Date.now() - c.at < CAND_TTL) return c.list;
  if (c && force && Date.now() - c.at < 2 * 60 * 1000) return c.list; // just refreshed, don't ask Shopify again
  const list = await listCandidateOrders();
  state.cand = { at: Date.now(), list };
  return list;
}

function findOrder(list, ev) {
  const tns = new Set([ev.tracking, ev.original].filter(Boolean));
  for (const o of list) for (const t of tracksOf(o)) if (tns.has(String(t.number).trim().toUpperCase())) return { o, t };
  const id = String(ev.orderId || '').toUpperCase();
  if (id && id !== 'YOUR ORDER ID') {
    for (const o of list) {
      const legacy = String(o.id).split('/').pop();
      if (o.name.replace(/^#/, '').toUpperCase() === id || legacy === id) {
        const t = tracksOf(o)[0] || { number: ev.tracking, company: 'DEX', fulfillment: o.fulfillments[0] };
        return { o, t };
      }
    }
  }
  return null;
}

const dexChains = new Map();
export function applyDexUpdate(ev) {
  const shop = config.shop;
  const job = (dexChains.get(shop) || Promise.resolve()).then(() => applyDexOnce(ev));
  dexChains.set(shop, job.catch(() => {}));
  return job;
}

async function applyDexOnce(ev) {
  const status = humanizeStatus(ev.status);
  const r = { courier: 'DEX', status };
  const final = isReturnStatus(status) || isDeliveredStatus(status);
  let hit = findOrder(await candidates(), ev);
  if (!hit && final) hit = findOrder(await candidates(true), ev);
  if (!hit) {
    if (final) log({ order: ev.orderId, tracking: ev.tracking, courier: 'DEX', status, note: 'DEX update received, but this order is not in the check list (already tagged, before the start order, cancelled or not fulfilled). Nothing changed.' });
    return { matched: false };
  }
  const summary = { checked: 1, returned: 0, delivered: 0, errors: 0 };
  await applyStatus(hit.o, hit.t, r, summary);
  if (summary.returned || summary.delivered) {
    clearReportCache();
    const state = getState();
    if (state.cand) state.cand.list = state.cand.list.filter((o) => o.id !== hit.o.id);
  }
  return { matched: true, order: hit.o.name, ...summary };
}

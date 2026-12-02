import { config } from './config.js';
import { listCandidateOrders, markReturned, markDelivered, fixReturnedShipping, clearReportCache } from './shopify.js';
import { trackAny, isReturnStatus, isDeliveredStatus } from './couriers.js';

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
  state.orders.set(o.id, {
    order: o.name, createdAt: o.createdAt, bookedAt: t.fulfillment?.createdAt || prev.bookedAt || '', tracking: t.number,
    courier: r.courier || t.company || '', status: r.status || '', error: r.error && !r.status ? r.error : '',
    isReturn: isReturnStatus(r.status), isDelivered: isDeliveredStatus(r.status), action: action ?? prev.action ?? '',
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
    if (summary.returned || summary.delivered) clearReportCache();
    state.lastRun = new Date().toISOString();
    state.lastSummary = summary;
  }
  return summary;
}

// Automatic check: ask each courier's API
export function runSync() {
  return guarded(async (summary) => {
    for (const o of await listCandidateOrders()) {
      for (const t of tracksOf(o)) {
        summary.checked++;
        const r = await trackAny(t.company, t.number);
        if (!r.status) {
          if (r.error && !r.skipped) { summary.errors++; log({ order: o.name, tracking: t.number, courier: t.company, error: r.error }); }
          remember(o, t, r);
          continue;
        }
        await applyStatus(o, t, r, summary);
        break; // one status per order
      }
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

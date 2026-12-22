import { config, getCouriers } from './config.js';

const fill = (str, c, tn) =>
  String(str)
    .replaceAll('{tn}', encodeURIComponent(tn))
    .replaceAll('{token}', c.secrets.token)
    .replaceAll('{username}', encodeURIComponent(c.secrets.username))
    .replaceAll('{password}', encodeURIComponent(c.secrets.password));

function deepFind(obj, key, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 8) return undefined;
  if (typeof obj[key] === 'string' && obj[key]) return obj[key];
  for (const v of Object.values(obj)) {
    const f = deepFind(v, key, depth + 1);
    if (f) return f;
  }
  return undefined;
}

// "domestic_delivered" -> "Domestic Delivered"
export const humanizeStatus = (s) => humanize(String(s || ''));
const humanize = (s) => (/^[a-z0-9_]+$/i.test(s) && s.includes('_') ? s.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()) : s);

// Tracking events may come newest-first or oldest-first: sort oldest -> newest by time / tag id
const evTime = (e) => {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(String(e?.TransactionTime || e?.transactionTime || ''));
  return m ? Date.UTC(+m[3], +m[1] - 1, +m[2], +m[4], +m[5], +(m[6] || 0)) : NaN;
};
function byTime(list) {
  if (!list.some((e) => e && typeof e === 'object' && (e.TransactionTime || e.TrackingTagID))) return list;
  return list.map((e, i) => ({ e, i })).sort((a, b) => {
    const ta = evTime(a.e); const tb = evTime(b.e);
    if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) return ta - tb;
    const ia = Number(a.e?.TrackingTagID); const ib = Number(b.e?.TrackingTagID);
    if (Number.isFinite(ia) && Number.isFinite(ib) && ia !== ib) return ia - ib;
    return a.i - b.i;
  }).map((x) => x.e);
}

function getPath(obj, path) {
  if (!path) return undefined;
  if (path.startsWith('**.')) return deepFind(obj, path.slice(3));
  // "-1" on a list = last item (e.g. latest tracking event)
  return path.split('.').reduce((o, k) => {
    if (o == null) return undefined;
    if (Array.isArray(o) && /^-\d+$/.test(k)) return byTime(o)[o.length + Number(k)];
    return o[k];
  }, obj);
}

// ---------- Shipper advice (re-attempt / return) given by an agent in the courier portal ----------
// Looks through the courier's whole answer (tracking history or PostEx shipper-advice list) for an
// event that says re-attempt / shipper advice, and returns the newest one: { label, at } or null.
const ADVICE_TEXT = /re[\s-]?attempt|shipper[\s-]?advi[cs]e/i;
const DATE_KEY = /time|date|updated|created|stamp/i;
function parseWhen(v) {
  const t = String(v || '').trim();
  if (!t) return NaN;
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?)?/i.exec(t);
  if (m) {
    let h = +(m[4] || 0); if (m[7]) h = (h % 12) + (/pm/i.test(m[7]) ? 12 : 0);
    return Date.UTC(+m[3], +m[1] - 1, +m[2], h, +(m[5] || 0), +(m[6] || 0)) - 5 * 3600000; // courier times are Pakistan time
  }
  const d = Date.parse(t);
  return Number.isNaN(d) ? NaN : d;
}
export function adviceFromRaw(raw, { numeric = false } = {}) {
  let best = null;
  const seen = new Set();
  const walk = (o, depth) => {
    if (!o || typeof o !== 'object' || depth > 8 || seen.has(o)) return;
    seen.add(o);
    if (!Array.isArray(o)) {
      let label = '';
      for (const [k, v] of Object.entries(o)) {
        if (typeof v === 'string' && ADVICE_TEXT.test(v) && !DATE_KEY.test(k)) { label = v.trim(); break; }
      }
      // PostEx shipper-advice list may only carry the number: 2 = re-attempt, 1 = return
      if (!label && numeric) {
        for (const [k, v] of Object.entries(o)) {
          if (/advice|statusid/i.test(k) && (v === 2 || v === '2')) { label = 'Re-attempt'; break; }
          if (/advice/i.test(k) && typeof v === 'string' && /return/i.test(v)) { label = v.trim(); break; }
        }
      }
      if (label) {
        let at = NaN;
        for (const [k, v] of Object.entries(o)) if (DATE_KEY.test(k) && typeof v === 'string') { at = parseWhen(v); if (!Number.isNaN(at)) break; }
        const item = { label: humanize(label).slice(0, 60), at: Number.isNaN(at) ? '' : new Date(at).toISOString() };
        if (!best || (item.at && (!best.at || item.at > best.at))) best = item;
      }
    }
    for (const v of Object.values(o)) walk(v, depth + 1);
  };
  walk(raw, 0);
  return best;
}

// PostEx: their official "get shipper advice" list for one parcel (needs the PostEx API key)
export async function postexAdvice(tn) {
  const token = getCouriers().find((c) => c.key === 'postex')?.secrets.token;
  if (!token) return null;
  for (const base of ['https://api.postex.pk/services/integration/api/order', 'https://api.postex.pk/service/integration/api/order']) {
    const { res, text } = await courierFetch('PostEx', `${base}/v1/get-shipper-advice/${encodeURIComponent(tn)}`, { headers: { token, Accept: 'application/json' } });
    if (res.status === 404 && !/statusCode/.test(text)) continue;
    if (!res.ok) return null;
    let json; try { json = JSON.parse(text); } catch { return null; }
    return adviceFromRaw(json?.dist ?? json, { numeric: true });
  }
  return null;
}

// Agar STATUS_PATH set nahi, to response mein status jaisa koi bhi field dhoondo
function guessStatus(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 5) return undefined;
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === 'string' && /status/i.test(k)) return v;
  }
  for (const v of Object.values(obj)) {
    const found = Array.isArray(v) ? guessStatus(v[v.length - 1] ?? v[0], depth + 1) : guessStatus(v, depth + 1);
    if (found) return found;
  }
  return undefined;
}

// For courier tracking pages that return HTML instead of JSON
const HTML_STATUSES = ['returned to shipper', 'returned to seller', 'return to origin', 'returned', 'delivered', 'out for delivery', 'in transit', 'picked up', 'booked', 'failed delivery', 'undelivered'];
function statusFromHtml(html) {
  const text = String(html).replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').toLowerCase();
  let best = null;
  for (const s of HTML_STATUSES) {
    const i = text.indexOf(s);
    if (i >= 0 && (best === null || i < best.i)) best = { s, i };
  }
  return best ? best.s.replace(/\b\w/g, (c) => c.toUpperCase()) : undefined;
}

// "Return – Reached at Origin" -> "return - reached at origin"
const norm = (status) => String(status || '').toLowerCase().replace(/[\u2010-\u2015]/g, '-').replace(/\s+/g, ' ').trim();

// Final return statuses of PostEx / M&P (parcel is back with the shipper or at origin)
// ("delivered to seller" / "back to shipper": DEX style names for a parcel handed back to the store)
const BUILTIN_RETURN = /\breturned\b|return(ed)? to (shipper|vendor|origin|seller|sender|merchant)|return ?- ?reached at origin|\brto\b|delivered (back )?to (shipper|vendor|origin|seller|sender|merchant)|back to (shipper|vendor|seller|sender|merchant)/;
// Return still on the way: not final yet
const RETURN_IN_PROGRESS = /return ?- ?in transit|return in process|return request|out for return|return(ed)? (in transit|in progress|initiated|pending)|returning to/;

// DEX (Daraz) status codes, e.g. "domestic_package_returned" or "Domestic Package Returned".
// Checked against DEX's own report (omsOrderStatus): ONLY these two are final. Everything else
// (back_to_shipper, with_hub_returned_from_station, return_at_transit_hub, ...) = still on the way.
const DEX_RETURNED = 'domestic package returned';
const DEX_DELIVERED = 'domestic delivered';
const dexCode = (s) => (/^domestic[ _]/.test(s) ? s.replace(/_/g, ' ') : null);

export function isReturnStatus(status) {
  const s = norm(status);
  const dex = dexCode(s);
  if (dex !== null) return dex === DEX_RETURNED;
  if (!s || RETURN_IN_PROGRESS.test(s)) return false;
  return BUILTIN_RETURN.test(s) || config.returnKeywords.some((k) => s.includes(k));
}

export function isDeliveredStatus(status) {
  const s = norm(status);
  const dex = dexCode(s);
  if (dex !== null) return dex === DEX_DELIVERED;
  if (!s || isReturnStatus(s)) return false;
  if (/undeliver|not delivered|fail|unsuccess|out for delivery|out-for-delivery|delivery attempt|attempted|re-attempt/.test(s)) return false;
  return /\bdelivered\b/.test(s);
}

// Guess the courier from the tracking number when Shopify's courier name doesn't tell us
// (M&P CNs: 15 digits starting with 5, PostEx: 14 digits, DEX: "PK-DEX...")
export function courierFromNumber(tn) {
  const t = String(tn || '').trim().toUpperCase();
  if (/^(PK-)?DEX/.test(t)) return 'dex';
  if (/^5\d{14}$/.test(t)) return 'mnp';
  if (/^\d{14}$/.test(t)) return 'postex';
  return '';
}

// -> { list: couriers to ask, known: the courier we think it is (or null) }
export function pickCouriers(trackingCompany, tn = '') {
  const couriers = getCouriers();
  const ready = (c) => c.enabled && c.trackUrl;
  const company = String(trackingCompany || '').toLowerCase();
  let known = couriers.find((c) => c.aliases.some((a) => company.includes(a)));
  if (!known) { const k = courierFromNumber(tn); known = couriers.find((c) => c.key === k); }
  if (known) return { list: ready(known) ? [known] : [], known };
  return { list: couriers.filter(ready), known: null }; // unknown courier: try all that are on
}

// ---------- Network helper: longer wait + retry when a courier server is slow or busy ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TIMEOUT_MS = Number(process.env.COURIER_TIMEOUT_MS) || 40000;          // wait up to 40 s for one answer
const RETRY_WAITS = process.env.COURIER_RETRY_WAITS ? process.env.COURIER_RETRY_WAITS.split(',').map(Number) : [3000, 8000];  // then try again after 3 s and 8 s
const isTempStatus = (st) => st === 408 || st === 429 || st >= 500;

// A "temporary" error = courier server slow / busy / down. Not our fault and not the order's:
// we just try again on the next run (no red error in the activity log).
function tempError(name, why) {
  const e = new Error(`${name} server ${why}. Will try again on the next check.`);
  e.temporary = true;
  return e;
}

// fetch with timeout + retries. Returns { res, text }. Throws tempError when the courier stays slow/busy.
export async function courierFetch(name, url, opts = {}) {
  let why = 'not answering';
  for (let attempt = 0; attempt <= RETRY_WAITS.length; attempt++) {
    if (attempt) await sleep(RETRY_WAITS[attempt - 1]);
    try {
      const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(TIMEOUT_MS) });
      const text = await res.text();
      if (isTempStatus(res.status)) { why = `busy (HTTP ${res.status})`; continue; }
      return { res, text };
    } catch (e) {
      why = e?.name === 'TimeoutError' || e?.name === 'AbortError' || /abort|timeout/i.test(e?.message || '') ? 'too slow (no answer in 40 s)' : 'not reachable';
    }
  }
  throw tempError(name, why);
}

// Short error text: never dump a whole HTML page into the log
export const shortBody = (text) => {
  const t = String(text || '');
  if (/^\s*</.test(t)) return (t.match(/<title>([^<]*)<\/title>/i)?.[1] || 'web page instead of data').trim();
  return t.slice(0, 200);
};

export async function trackOne(c, tn) {
  const url = fill(c.trackUrl, c, tn);
  const headers = { Accept: 'application/json' };
  for (const [k, v] of Object.entries(c.headers)) headers[k] = fill(v, c, tn);
  const opts = { method: c.method || 'GET', headers };
  if (c.body && opts.method !== 'GET') opts.body = fill(c.body, c, tn).replaceAll(encodeURIComponent(tn), tn);
  const { res, text } = await courierFetch(c.name, url, opts);
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  if (!res.ok) throw new Error(`${c.name} HTTP ${res.status}: ${shortBody(text)}`);
  // With a status field set, only that field counts (e.g. PostEx {"statusCode":"404"} = not a PostEx parcel)
  const status = c.statusPath
    ? getPath(json, c.statusPath)
    : json.raw !== undefined ? statusFromHtml(json.raw) : guessStatus(json);
  return { courier: c.name, status: status ? humanize(String(status)) : '', raw: json };
}

// down = Set of courier keys whose server is down in this run (skip them, try next run)
export async function trackAny(trackingCompany, tn, down = new Set()) {
  const errors = [];
  let lastRaw;
  let temp = 0;
  let tempKey = null;
  const { list, known } = pickCouriers(trackingCompany, tn);
  if (!list.length) {
    const builtIn = known && ['postex', 'mnp'].includes(known.key);
    return {
      courier: known?.name || trackingCompany || null, status: '', skipped: true,
      error: builtIn ? `${known.name} is off. Turn it on in Settings.` : 'No automatic tracking for this courier. Use "Upload courier report (CSV / Excel)".',
    };
  }
  for (const c of list) {
    if (down.has(c.key)) { temp++; tempKey = c.key; errors.push(`${c.name} server is busy right now. Will try again on the next check.`); continue; }
    try {
      const r = await trackOne(c, tn);
      if (r.status) return r;
      lastRaw = r.raw;
      errors.push(`${c.name}: not found (${JSON.stringify(r.raw).slice(0, 150)})`);
    } catch (e) {
      if (e.temporary) { temp++; tempKey = c.key; }
      errors.push(e.message);
    }
  }
  const r = { courier: known?.name || null, status: '', error: errors.join('; '), raw: lastRaw };
  // Only "courier busy/slow" problems: not a real error, just check again next time
  if (temp && temp === errors.length) { r.temporary = true; r.courierKey = tempKey; r.courier = r.courier || list.find((c) => c.key === tempKey)?.name; }
  return r;
}

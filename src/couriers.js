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
const humanize = (s) => (/^[a-z0-9_]+$/i.test(s) && s.includes('_') ? s.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()) : s);

function getPath(obj, path) {
  if (!path) return undefined;
  if (path.startsWith('**.')) return deepFind(obj, path.slice(3));
  return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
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

export function isReturnStatus(status) {
  const s = String(status || '').toLowerCase();
  if (!s) return false;
  // "return request" / "return in process" bhi pakra jaye ga; agar sirf final chahiye to RETURN_KEYWORDS badlein
  return config.returnKeywords.some((k) => s.includes(k));
}

export function isDeliveredStatus(status) {
  const s = String(status || '').toLowerCase();
  if (!s || isReturnStatus(s)) return false;
  if (/undeliver|not delivered|out for delivery|delivery attempt|attempted/.test(s)) return false;
  return /\bdelivered\b/.test(s);
}

export function pickCouriers(trackingCompany) {
  const couriers = getCouriers();
  const enabled = couriers.filter((c) => c.enabled && c.trackUrl);
  const company = String(trackingCompany || '').toLowerCase();
  const match = enabled.filter((c) => c.aliases.some((a) => company.includes(a)));
  if (match.length) return match;
  // Known courier that is not connected (e.g. DEX without API): don't ask other couriers
  if (couriers.some((c) => c.aliases.some((a) => company.includes(a)))) return [];
  return enabled; // unknown courier name: try all
}

export async function trackOne(c, tn) {
  const url = fill(c.trackUrl, c, tn);
  const headers = { Accept: 'application/json' };
  for (const [k, v] of Object.entries(c.headers)) headers[k] = fill(v, c, tn);
  const opts = { method: c.method || 'GET', headers, signal: AbortSignal.timeout(20000) };
  if (c.body && opts.method !== 'GET') opts.body = fill(c.body, c, tn).replaceAll(encodeURIComponent(tn), tn);
  const res = await fetch(url, opts);
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  if (!res.ok) throw new Error(`${c.name} HTTP ${res.status}: ${text.slice(0, 200)}`);
  const status = getPath(json, c.statusPath) ?? (json.raw !== undefined ? statusFromHtml(json.raw) : guessStatus(json));
  return { courier: c.name, status: status ? humanize(String(status)) : '', raw: json };
}

export async function trackAny(trackingCompany, tn) {
  const errors = [];
  let lastRaw;
  for (const c of pickCouriers(trackingCompany)) {
    try {
      const r = await trackOne(c, tn);
      if (r.status) return r;
      lastRaw = r.raw;
      errors.push(`${c.name}: no status in response: ${JSON.stringify(r.raw).slice(0, 200)}`);
    } catch (e) {
      errors.push(e.message);
    }
  }
  if (!pickCouriers(trackingCompany).length) {
    return { courier: trackingCompany || null, status: '', skipped: true, error: 'No automatic tracking for this courier. Use "Upload courier report (CSV / Excel)".' };
  }
  return { courier: null, status: '', error: errors.join('; '), raw: lastRaw };
}

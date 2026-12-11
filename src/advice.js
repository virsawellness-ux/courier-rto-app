// Shipper advice for stuck parcels: an agent clicks "Re-attempt" (or "Return") in the dashboard.
// We remember who clicked, when and why (per store), and for PostEx parcels we can also send it
// to PostEx with their official Shipper Advice API (statusId 1 = Return, 2 = Re-attempt).
import { current, getCouriers } from './config.js';
import { getSnapshot, saveSnapshot } from './db.js';
import { courierFetch, courierFromNumber, shortBody } from './couriers.js';

const KEY = 'shipper-advice';
const ACTIONS = { reattempt: { label: 'Re-attempt', postex: 2 }, return: { label: 'Return', postex: 1 } };
const clean = (v, n) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);

async function load() {
  const s = await getSnapshot(current().shop, KEY).catch(() => null);
  return s?.data && typeof s.data === 'object' ? s.data : {};
}

// -> { TRACKING: [ newest first: { action, label, by, remarks, at, sent, courierMsg } ] }
export async function listAdvice() {
  return load();
}

async function sendPostex(tn, action, remarks) {
  const token = getCouriers().find((c) => c.key === 'postex')?.secrets.token || '';
  if (!token) return { sent: false, msg: 'PostEx API key is not saved in Settings' };
  const body = JSON.stringify({ trackingNumber: tn, statusId: ACTIONS[action].postex, remarks: remarks || ACTIONS[action].label });
  let last = '';
  for (const base of ['https://api.postex.pk/services/integration/api/order', 'https://api.postex.pk/service/integration/api/order']) {
    const { res, text } = await courierFetch('PostEx', `${base}/v2/save-shipper-advice`, {
      method: 'PUT', headers: { token, 'Content-Type': 'application/json', Accept: 'application/json' }, body,
    });
    let json = null;
    try { json = JSON.parse(text); } catch { /* not json */ }
    const code = String(json?.statusCode ?? res.status);
    const msg = clean(json?.statusMessage || json?.message || shortBody(text), 200);
    if (res.ok && /^2/.test(code)) return { sent: true, msg: msg || 'Saved at PostEx' };
    last = `PostEx: ${msg || 'HTTP ' + res.status}`;
    if (res.status !== 404) break;
  }
  return { sent: false, msg: last };
}

export async function addAdvice({ tracking, action, by, remarks, order, courier, toCourier }) {
  const tn = clean(tracking, 60);
  if (!tn) throw new Error('Tracking number missing');
  if (!ACTIONS[action]) throw new Error('Choose Re-attempt or Return');
  const who = clean(by, 60);
  if (!who) throw new Error('Please write your name');
  const note = clean(remarks, 300);
  const isPostex = courierFromNumber(tn) === 'postex' || /postex/i.test(courier || '');
  let sent = false; let courierMsg = '';
  if (toCourier && isPostex) {
    try { ({ sent, msg: courierMsg } = await sendPostex(tn, action, note)); } catch (e) { courierMsg = clean(e.message, 200); }
  } else if (toCourier) {
    courierMsg = 'Saved in app only (this courier has no advice API)';
  }
  const entry = { action, label: ACTIONS[action].label, by: who, remarks: note, at: new Date().toISOString(), order: clean(order, 40), sent, courierMsg };
  const all = await load();
  all[tn] = [entry, ...(all[tn] || [])].slice(0, 20);
  // keep the saved list small: drop the oldest parcels after 3000
  const keys = Object.keys(all);
  if (keys.length > 3000) {
    keys.sort((a, b) => String(all[a][0]?.at).localeCompare(String(all[b][0]?.at)));
    for (const k of keys.slice(0, keys.length - 3000)) delete all[k];
  }
  await saveSnapshot(current().shop, KEY, all);
  return { tracking: tn, entry, history: all[tn] };
}

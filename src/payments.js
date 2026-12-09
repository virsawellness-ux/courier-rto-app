// Courier payments: how much money the courier actually paid for each parcel
// (COD collected minus all courier charges). PostEx: read from the PostEx API.
// DEX / M&P (no payment API): from the payment report the merchant uploads.
import { config, current, getCouriers } from './config.js';
import { getState } from './sync.js';
import { gql, sinceDate, inRange, courierName } from './shopify.js';
import { getPayments, savePayments } from './db.js';
import { courierFetch, shortBody } from './couriers.js';

const PX = 'https://api.postex.pk/services/integration/api/order/v1';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const TN = (v) => String(v ?? '').trim().toUpperCase();
const money = (v) => {
  if (v == null || v === '' || typeof v === 'boolean') return null;
  const raw = String(v).trim();
  const s = raw.replace(/,/g, '').replace(/[^\d.-]/g, '');
  if (!s || s === '-' || s === '.') return null;
  let n = Number(s);
  if (/^\(.*\)$/.test(raw) && n > 0) n = -n; // accounting style: (375.84) = -375.84
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
};

// Every simple value in a JSON answer, by lower-case key (first one wins)
function flat(obj, out = {}, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 6) return out;
  for (const [k, v] of Object.entries(obj)) {
    if (v && typeof v === 'object') { if (!Array.isArray(v)) flat(v, out, depth + 1); }
    else if (!(k.toLowerCase() in out)) out[k.toLowerCase()] = v;
  }
  return out;
}

function toDate(v) {
  const s = String(v ?? '').trim();
  if (!s) return '';
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})/.exec(s); // 25/11/2026 (day first)
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  if (/^\d{5}(\.\d+)?$/.test(s)) return new Date(Date.UTC(1899, 11, 30) + Number(s) * 86400000).toISOString().slice(0, 10); // Excel
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
}

/**
 * PostEx track-order + payment-status answers -> { cod, charges, net, paid, paidOn, ref }
 * Field names differ a little between PostEx accounts, so we look for them by name.
 */
// Same sums as the PostEx payment statement:
// Net = COD - Shipping - GST (16% of shipping) - WH Income Tax (2% of COD) - WH Sales Tax (2% of COD)
// e.g. COD 1,749: 1,749 - 132 - 21.12 - 34.98 - 34.98 = 1,525.92
export const PX_GST = 0.16;
export const PX_WH = 0.02;
const r2 = (n) => Math.round(n * 100) / 100;
export function readPostex(track, pay, isReturn) {
  const t = flat(track?.dist ?? track);
  const p = flat(pay?.dist ?? pay);
  const all = { ...t, ...p };
  const pick = (...keys) => { for (const k of keys) { const v = money(all[k]); if (v != null) return v; } return null; };
  const cod = pick('invoicepayment', 'codamount', 'cod', 'cashondelivery', 'collectedamount');
  // Shipping: PostEx "transactionFee" (forward) and "reversalFee" (return)
  const ship = pick('shippingcharges', 'shippingcharge', 'deliverycharges', 'transactionfee');
  const rev = pick('reversalfee', 'returncharges');
  const shipping = ship == null && rev == null ? null : (ship || 0) + (rev || 0);
  // GST on shipping: from PostEx if given, else 16%
  const taxGiven = [pick('gst', 'salestaxonservices'), pick('transactiontax'), pick('reversaltax')];
  const gst = taxGiven.some((v) => v != null) ? taxGiven.reduce((a, v) => a + (v || 0), 0) : shipping != null ? r2(shipping * PX_GST) : null;
  // PostEx's own status says Return: no COD, only shipping + GST are cut
  if (/return/i.test(String(all.transactionstatus || all.orderstatus || ''))) isReturn = true;
  const codNow = isReturn ? 0 : cod; // returned parcel: no cash collected
  // Withholding taxes (2% income + 2% sales) on the COD amount
  const whInc = pick('whincometax', 'withholdingincometax', 'incometax') ?? (codNow ? r2(codNow * PX_WH) : 0);
  const whSales = pick('whsalestax', 'withholdingsalestax') ?? (codNow ? r2(codNow * PX_WH) : 0);
  const charges = shipping == null ? null : r2(shipping + (gst || 0) + whInc + whSales);
  const net = charges == null ? null : r2((codNow || 0) - charges);
  const settledRaw = all.settle ?? all.settled ?? all.issettled ?? all.settlementstatus ?? all.paymentstatus;
  const paidOn = toDate(all.settlementdate || all.balancepaymentdate || all.reservepaymentdate || all.upfrontpaymentdate || all.paymentdate || all.paiddate);
  const paid = settledRaw === true || /^(true|yes|settled|paid|1)$/i.test(String(settledRaw ?? '').trim()) || (paidOn !== '' && (pick('balancepayment', 'reservepayment', 'upfrontpayment') || 0) > 0);
  const ref = ['cprnumber_1', 'cprnumber_2', 'cprnumber_3', 'cprnumber', 'cpr', 'paymentreference', 'chequenumber']
    .map((k) => all[k]).filter((v) => v != null && String(v).trim() && String(v).trim() !== '0').map(String);
  return { cod: codNow, charges, net, paid, paidOn, ref: [...new Set(ref)].join(', '),
    detail: { shipping, gst, whInc, whSales }, calc: 2 };
}

async function pxGet(path, token) {
  const { res, text } = await courierFetch('PostEx', `${PX}/${path}`, { headers: { token, Accept: 'application/json' } });
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text.slice(0, 500) }; }
  if (!res.ok) throw new Error(`PostEx HTTP ${res.status}: ${shortBody(text)}`);
  return json;
}

const postexToken = () => getCouriers().find((c) => c.key === 'postex')?.secrets.token || '';

// Raw PostEx answers for one parcel (for the "check one parcel" box)
export async function postexRaw(tn) {
  const token = postexToken();
  if (!token) throw new Error('PostEx API key is not saved. Add it in Settings.');
  const [track, pay] = await Promise.all([
    pxGet(`track-order/${encodeURIComponent(tn)}`, token).catch((e) => ({ error: e.message })),
    pxGet(`payment-status/${encodeURIComponent(tn)}`, token).catch((e) => ({ error: e.message })),
  ]);
  return { track, pay, read: readPostex(track, pay, false) };
}

// ---------- M&P: their public CN tracking API (no key) also shows COD, courier invoice and payment ----------
// Fields from the M&P COD API manual, section 6.1: CODAmount, AmountInvoiced / CNTrackingInvDetail[].AmountInvoiced,
// PaymentID, PaymentDate, AmountPaid, InstrumentNumber, AdjustedPaymentID, AdjustedPaymentDate
const MNP_URL = 'https://tracking.mulphilog.com.pk/api/CNTracking?consignment={tn}&id=4';
async function mnpGet(tn) {
  const { res, text } = await courierFetch('M&P', MNP_URL.replace('{tn}', encodeURIComponent(tn)), { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`M&P HTTP ${res.status}: ${shortBody(text)}`);
  try { return JSON.parse(text); } catch { throw new Error('M&P gave no data: ' + shortBody(text)); }
}

export function readMnp(json, isReturn, shopifyTotal = null) {
  const first = Array.isArray(json) ? json[0] : json;
  const d = first?.tracking_Details?.[0];
  if (!d) throw new Error('M&P: ' + (first?.message || 'consignment not found'));
  // COD: M&P's CODAmount, else the Shopify order total (COD orders)
  const cod = money(d.CODAmount) ?? money(shopifyTotal);
  // Only the courier invoice rows are M&P's charges
  const allInv = Array.isArray(d.CNTrackingInvDetail) ? d.CNTrackingInvDetail : [];
  const inv = allInv.filter((x) => !x.InvoiceType || /courier/i.test(String(x.InvoiceType)));
  let charges = inv.length ? inv.reduce((s, x) => s + (money(x.AmountInvoiced) || 0), 0) : money(d.AmountInvoiced);
  if (charges === 0 && !inv.some((x) => x.InvoiceNumber)) charges = null; // not invoiced yet
  const paidAmt = money(d.AmountPaid);
  let invAmt = charges;
  const payId = [d.PaymentID, d.AdjustedPaymentID].map((x) => String(x ?? '').trim()).filter((x) => x && x !== '0');
  const paid = payId.length > 0 || (paidAmt || 0) > 0;
  const codNow = isReturn ? 0 : cod;
  let net = null;
  // AmountPaid = what M&P paid for this CN. If it is the full COD, take the invoice off ourselves.
  if (paidAmt > 0) net = charges && cod != null && paidAmt >= cod ? paidAmt - charges : paidAmt;
  else if (charges != null && (isReturn || codNow != null)) {
    const m = mnpSums(codNow || 0, charges);
    charges = m.charges; net = m.net;
  }
  return {
    calc: 5, inv: invAmt, cod: codNow, charges, net, paid,
    paidOn: toDate(d.PaymentDate || d.AdjustedPaymentDate),
    ref: [...new Set([...payId, String(d.InstrumentNumber ?? '').trim()].filter(Boolean))].join(', '),
  };
}

// ---------- M&P Payment Report API (COD API manual 4.2): needs the API username, password and location ID ----------
const MNP_PAY_URL = 'https://mnpcourier.com/mycodapi/api/Reports/Payment_Report';
const MNP_QSR_URL = 'https://mnpcourier.com/mycodapi/api/Reports/QSR_Report';
export const MNP_WTH = 0.04;
export const MNP_GST = 0.16;
// M&P tracking "AmountInvoiced" = shipping + 15% fuel surcharge (e.g. 390 -> 448.5), without GST.
// M&P payment report: Invoice = that + 16% GST, WH tax = 4% of (COD - Invoice), Net Payable = COD - Invoice - WH tax
// e.g. COD 2,894, shipping 390: invoice 520.26, WH 94.95, net 2,278.79
export function mnpSums(cod, inv) {
  const invoice = r2(inv * (1 + MNP_GST));
  const wh = cod ? r2(cod * MNP_WTH) : 0; // sarda's sums: 4% of the full COD
  const charges = r2(invoice + wh);
  return { inv, invoice, wh, charges, net: r2(cod - charges) };
}
async function mnpPost(url, body) {
  const { res, text } = await courierFetch('M&P', url, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`M&P report HTTP ${res.status}: ${shortBody(text)}`);
  const json = JSON.parse(text);
  const blocks = Array.isArray(json) ? json : [json];
  for (const b of blocks) if (b?.isSuccess === false || b?.isSuccess === 'false') throw new Error('M&P report: ' + (b.message || 'failed'));
  return blocks.flatMap((b) => b?.Details || b?.details || []);
}
const mnpCreds = () => {
  const c = getCouriers().find((x) => x.key === 'mnp')?.secrets || {};
  return c.username && c.password && c.token ? { user: c.username, pass: c.password, loc: c.token } : null;
};

// One detail row of the report -> { cn, cod, charges, net, paidOn, ref }
export function readMnpPayRow(d) {
  const f = Object.fromEntries(Object.entries(flat(d)).map(([k, v]) => [k.replace(/[^a-z0-9]/g, ''), v]));
  const pick = (...re) => { for (const r of re) { const k = Object.keys(f).find((x) => r.test(x)); if (k && money(f[k]) != null) return money(f[k]); } return null; };
  const cnKey = Object.keys(f).find((k) => /consignment|^cn$|^cnno|^cnnumber/.test(k));
  const cn = cnKey ? TN(f[cnKey]) : '';
  const cod = pick(/^codamt$|^codamount$|^cod$/, /^rramount$/);
  const net = pick(/^netpayable$/, /^netamount$/, /^amountpaid$/);
  const invoice = pick(/^invoiceamount$/, /^amountinvoiced$/);
  const wth = pick(/^wthtax$/, /^withholding/) ?? ((pick(/^incometax/) || 0) + (pick(/^salestax/) || 0) || null);
  let charges = invoice != null || wth != null ? r2((invoice || 0) + (wth || 0)) : null;
  if (cod != null && net != null) charges = r2(cod - net);
  return {
    cn, cod, charges, net: net ?? (cod != null && charges != null ? r2(cod - charges) : null),
    paidOn: toDate(f.paidon || f.paymentdate || f.instrumentdate), ref: [f.paymentid, f.instrumentnumber].filter((x) => x != null && String(x).trim()).join(', '),
  };
}

// CN -> payment, for the last 90 days (M&P allows 31 days per call). Kept for 1 hour.
async function mnpPayments(force) {
  const cr = mnpCreds();
  if (!cr) return null;
  const cache = current().cache;
  if (!force && cache.mnpPay && Date.now() - cache.mnpPay.at < 3600000) return cache.mnpPay;
  const map = new Map(); const sample = []; const payRows = []; let error = '';
  for (let i = 0; i < 3; i++) {
    const to = new Date(Date.now() - i * 30 * 86400000); const from = new Date(to.getTime() - 30 * 86400000);
    try {
      const { res, text } = await courierFetch('M&P', MNP_PAY_URL, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ UserName: cr.user, Password: cr.pass, dateFrom: from.toISOString(), dateTo: to.toISOString(), locationID: cr.loc }),
      });
      if (!res.ok) throw new Error(`M&P payment report HTTP ${res.status}: ${shortBody(text)}`);
      const json = JSON.parse(text);
      for (const blk of Array.isArray(json) ? json : [json]) {
        if (blk?.isSuccess === false) throw new Error('M&P payment report: ' + (blk.message || 'failed'));
        for (const d of blk?.Details || blk?.details || []) {
          if (sample.length < 3) sample.push(d);
          payRows.push(d);
          const v = readMnpPayRow(d);
          if (v.cn) map.set(v.cn, v);
        }
      }
    } catch (e) { error = e.message; break; }
  }
  // Payment rows by instrument (cheque / IBFT) number -> payment date
  const byInstr = new Map();
  for (const d of payRows) { const v = readMnpPayRow(d); const k = String(d.InstrumentNumber ?? d.instrumentNumber ?? '').trim(); if (k) byInstr.set(k, v); }
  // QSR report (per CN, per month): CHEQUENO filled = M&P has paid this CN
  const qsrSample = [];
  for (let i = 0; i < 3 && !error; i++) {
    const d0 = new Date(); d0.setUTCDate(1); d0.setUTCMonth(d0.getUTCMonth() - i);
    try {
      for (const d of await mnpPost(MNP_QSR_URL, { UserName: cr.user, Password: cr.pass, MonthNumber: d0.getUTCMonth() + 1, year: d0.getUTCFullYear(), locationID: cr.loc })) {
        if (qsrSample.length < 2) qsrSample.push(d);
        const cn = TN(d.consignmentNumber ?? d.ConsignmentNumber ?? '');
        const chq = String(d.CHEQUENO ?? d.ChequeNo ?? '').trim();
        if (!cn || map.has(cn)) continue;
        const pay = chq ? byInstr.get(chq) : null;
        map.set(cn, { cn, qsr: true, paid: Boolean(chq), cod: money(d.CODAmount), paidOn: pay?.paidOn || '', ref: chq, rrStatus: d.RRStatus || '' });
      }
    } catch (e) { error = e.message; }
  }
  cache.mnpPay = { at: Date.now(), map, sample, qsrSample, error };
  return cache.mnpPay;
}

export async function mnpRaw(tn) {
  const json = await mnpGet(tn);
  let read; try { read = readMnp(json, false); } catch (e) { read = { error: e.message }; }
  const pr = await mnpPayments(true).catch((e) => ({ error: e.message, map: new Map(), sample: [] }));
  const fromReport = pr?.map.get(TN(tn));
  if (fromReport?.qsr) read = { ...read, paid: fromReport.paid, paidOn: fromReport.paidOn, ref: fromReport.ref };
  else if (fromReport) read = { ...fromReport, paid: true };
  return { track: json, read, pay: pr ? { error: pr.error || '', parcelsInReports: pr.map.size, thisParcel: fromReport || 'not in the M&P reports (last 3 months)', paymentSample: pr.sample, qsrSample: pr.qsrSample } : 'M&P payment login not saved in Settings' };
}

// ---------- Parcel list (delivered + returned) ----------
const isPostex = (r) => /postex/i.test(r.courier || '');
const isMnp = (r) => /m&p|mnp/i.test(r.courier || '');

// Delivered / returned parcels from Shopify: our tags, or Shopify delivery status "Delivered"
async function shopifyParcels() {
  const since = await sinceDate();
  const q = `created_at:>=${since} AND fulfillment_status:shipped AND -status:cancelled`;
  const out = [];
  let after = null;
  do {
    const d = await gql(
      `query($q:String!,$after:String){ orders(first:100, after:$after, query:$q, sortKey:CREATED_AT, reverse:true){
        pageInfo{ hasNextPage endCursor }
        nodes{ name createdAt tags currentTotalPriceSet{ shopMoney{ amount } } fulfillments(first:5){ displayStatus trackingInfo(first:3){ number company } } } } }`,
      { q, after }
    );
    for (const o of d.orders.nodes) {
      if (!inRange(o.name)) continue;
      const ret = o.tags.includes(config.returnTag);
      const del = !ret && (o.tags.includes(config.deliveredTag) || o.fulfillments.some((f) => f.displayStatus === 'DELIVERED'));
      if (!ret && !del) continue;
      const t = o.fulfillments.flatMap((f) => f.trackingInfo).find((x) => x.number);
      if (!t) continue;
      out.push({ tracking: TN(t.number), order: o.name, orderDate: o.createdAt.slice(0, 10), courier: courierName(t.company, o.tags, t.number), parcel: ret ? 'Returned' : 'Delivered', total: money(o.currentTotalPriceSet?.shopMoney?.amount) });
    }
    after = d.orders.pageInfo.hasNextPage ? d.orders.pageInfo.endCursor : null;
  } while (after && out.length < 5000);
  return out;
}

// Add new delivered / returned parcels to the payments list (as "waiting for payment")
async function addParcels(rows, force) {
  const cache = current().cache;
  const found = [];
  for (const o of getState().orders.values()) {
    if (!o.tracking || !(o.isDelivered || o.isReturn)) continue;
    found.push({ tracking: TN(o.tracking), order: o.order, orderDate: String(o.createdAt || '').slice(0, 10), courier: courierName(o.courier, [], o.tracking), parcel: o.isReturn ? 'Returned' : 'Delivered' });
  }
  if (force || !cache.paySeedAt || Date.now() - cache.paySeedAt > 6 * 3600000) {
    found.push(...await shopifyParcels());
    cache.paySeedAt = Date.now();
  }
  const changed = [];
  for (const f of found) {
    const old = rows.get(f.tracking);
    if (!old) { const r = { ...f, source: '', paid: false }; rows.set(f.tracking, r); changed.push(r); continue; }
    // Keep what we know, fill in what is missing (e.g. a report row without the order number)
    let ch = false;
    for (const k of ['order', 'orderDate', 'courier', 'total']) if (old[k] == null || old[k] === '') if (f[k] != null && f[k] !== '') { old[k] = f[k]; ch = true; }
    if (old.parcel !== f.parcel && f.parcel === 'Returned') { old.parcel = 'Returned'; ch = true; }
    if (!old.parcel) { old.parcel = f.parcel; ch = true; }
    if (ch) changed.push(old);
  }
  return changed;
}

// ---------- Refresh: new parcels + PostEx payments ----------
const running = new Map(); // shop -> { done, total, startedAt }
export const payProgress = () => running.get(config.shop) || null;

export async function refreshPayments({ force = false, max = 150 } = {}) {
  const shop = config.shop;
  if (running.has(shop)) return { skipped: true };
  const prog = { done: 0, total: 0, startedAt: Date.now() };
  running.set(shop, prog);
  const out = { added: 0, checked: 0, paid: 0, errors: [] };
  try {
    const rows = await getPayments(shop);
    const added = await addParcels(rows, force);
    out.added = added.length;
    await savePayments(shop, added);
    const mpSave = [];
    // M&P payments from the Payment Report API (when the login is saved)
    const mp = await mnpPayments(force).catch((e) => { out.errors.push(e.message); return null; });
    if (mp?.error && out.errors.length < 5) out.errors.push(mp.error);
    if (mp?.map.size) {
      for (const r of rows.values()) {
        const v = isMnp(r) && r.source !== 'report' && mp.map.get(r.tracking);
        if (v?.qsr) {
          if (!v.paid || (r.paid && r.ref === v.ref && r.paidOn === v.paidOn)) continue;
          Object.assign(r, { paid: true, paidOn: v.paidOn || r.paidOn || '', ref: v.ref });
          if (r.cod == null && v.cod != null) r.cod = v.cod;
          mpSave.push(r); out.paid++;
          continue;
        }
        if (!v || (r.paid && r.source === 'M&P payment report' && r.net === v.net)) continue;
        Object.assign(r, { cod: v.cod ?? r.cod, charges: v.charges, net: v.net, paid: true, paidOn: v.paidOn || r.paidOn, ref: v.ref, source: 'M&P payment report', error: '', checkedAt: new Date().toISOString() });
        mpSave.push(r); out.paid++;
      }
    }
    await savePayments(shop, mpSave);
    const token = postexToken();
    const due = [...rows.values()]
      .filter((r) => ((isPostex(r) && token) || isMnp(r)) && r.source !== 'report' && ((!r.paid) || (isPostex(r) && r.calc !== 2) || (isMnp(r) && r.net == null)) && (force || (isPostex(r) && r.calc !== 2) || !r.checkedAt || Date.now() - new Date(r.checkedAt).getTime() > 3 * 3600000))
      .sort((a, b) => String(a.checkedAt || '').localeCompare(String(b.checkedAt || '')))
      .slice(0, max);
    prog.total = due.length;
    let batch = [];
    const down = new Set(); const inARow = {}; // courier server slow/busy: skip it for the rest of this refresh
    for (const r of due) {
      const ck = isMnp(r) ? 'M&P' : 'PostEx';
      if (down.has(ck)) { prog.done++; continue; } // checked again next time
      try {
        let v; let source;
        if (isMnp(r)) {
          v = readMnp(await mnpGet(r.tracking), r.parcel === 'Returned', r.total);
          if (r.paid) Object.assign(v, { paid: true, paidOn: r.paidOn, ref: r.ref }); // paid per M&P QSR report
          source = 'M&P API';
        } else {
          const [track, pay] = await Promise.all([
            pxGet(`track-order/${encodeURIComponent(r.tracking)}`, token),
            pxGet(`payment-status/${encodeURIComponent(r.tracking)}`, token).catch(() => null),
          ]);
          v = readPostex(track, pay, r.parcel === 'Returned');
          source = 'PostEx API';
        }
        Object.assign(r, v, { source, checkedAt: new Date().toISOString(), error: '' });
        inARow[ck] = 0;
        out.checked++;
        if (v.paid) out.paid++;
      } catch (e) {
        if (e.temporary) {
          // Not this parcel's problem: leave it as it was, it is checked again next time
          if ((inARow[ck] = (inARow[ck] || 0) + 1) >= 3) { down.add(ck); if (out.errors.length < 5) out.errors.push(e.message); }
          prog.done++;
          continue;
        }
        r.checkedAt = new Date().toISOString(); r.error = e.message.slice(0, 200);
        if (out.errors.length < 5) out.errors.push(`${r.tracking}: ${r.error}`);
      }
      batch.push(r);
      prog.done++;
      if (batch.length >= 25) { await savePayments(shop, batch); batch = []; }
      await wait(250);
    }
    await savePayments(shop, batch);
  } catch (e) {
    out.errors.push(e.message);
  } finally {
    running.delete(shop);
  }
  current().cache.payLast = { at: new Date().toISOString(), ...out };
  return out;
}

// ---------- Upload of a courier payment report ----------
// rows: [{ tracking, order, cod, charges, net, date, ref }]
export async function importPayments(rowsIn, courier) {
  const shop = config.shop;
  const rows = await getPayments(shop);
  const out = { saved: 0, newParcels: 0, skipped: 0, problems: [] };
  const save = [];
  for (const [i, x] of rowsIn.entries()) {
    const tracking = TN(x.tracking).replace(/\s+/g, '');
    const cod = money(x.cod);
    let net = money(x.net);
    let charges = money(x.charges);
    if (net == null && cod != null) net = cod - (charges || 0);
    // Both COD and net known (e.g. PostEx statement): charges = everything cut (shipping + GST + taxes)
    else if (net != null && cod != null) charges = Math.round((cod - net) * 100) / 100;
    if (!tracking || net == null) {
      out.skipped++;
      if (out.problems.length < 30) out.problems.push(`Row ${i + 2}: ${!tracking ? 'no tracking number' : 'no amount'}`);
      continue;
    }
    const old = rows.get(tracking);
    if (!old) out.newParcels++;
    const r = {
      ...(old || { tracking }),
      parcel: /return/i.test(String(x.status || '')) ? 'Returned' : /deliver/i.test(String(x.status || '')) ? 'Delivered' : old?.parcel || (net < 0 ? 'Returned' : 'Delivered'),
      courier: old?.courier || courier,
      order: old?.order || String(x.order ?? '').trim().slice(0, 40),
      cod, charges: charges ?? (cod != null ? Math.round((cod - net) * 100) / 100 : null), net,
      paid: true, paidOn: toDate(x.date) || old?.paidOn || new Date().toISOString().slice(0, 10),
      ref: String(x.ref ?? '').trim().slice(0, 80) || old?.ref || '', source: 'report', error: '',
      checkedAt: new Date().toISOString(),
    };
    rows.set(tracking, r);
    save.push(r);
    out.saved++;
  }
  await savePayments(shop, save);
  return out;
}

// ---------- Page data ----------
// Rows saved by the older PostEx code had charges = shipping + GST only and amount = COD.
// Fix them in place with the statement sums (no PostEx call needed).
function upgradePostex(r) {
  if (!isPostex(r) || r.source === 'report' || r.calc === 2 || r.charges == null) return false;
  const cod = r.parcel === 'Returned' ? 0 : (r.cod || 0);
  const wh = 2 * r2(cod * PX_WH);
  r.cod = cod;
  r.charges = r2(r.charges + wh);
  r.net = r2(cod - r.charges);
  r.detail = { shipping: null, gst: null, whInc: wh / 2, whSales: wh / 2 };
  r.calc = 2;
  return true;
}

// Older M&P rows: amount was COD - invoice; add the 4% WTH tax like the M&P portal
function upgradeMnp(r) {
  if (!isMnp(r) || r.source !== 'M&P API' || r.calc === 5 || r.charges == null || r.net == null) return false;
  const cod = r.parcel === 'Returned' ? 0 : (r.cod || 0);
  // Get back the plain tracking amount from the older sums
  let inv = r.inv ?? r.charges;
  if (r.inv == null && r.calc === 3 && cod > r.charges) inv = r2((r.charges - cod * MNP_WTH) / (1 - MNP_WTH));
  Object.assign(r, mnpSums(cod, inv), { calc: 5 });
  return true;
}

export async function paymentsList() {
  const all = await getPayments(config.shop);
  const fixed = [...all.values()].filter((r) => upgradePostex(r) || upgradeMnp(r));
  if (fixed.length) await savePayments(config.shop, fixed);
  const rows = [...all.values()];
  return {
    rows: rows.map((r) => ({
      tracking: r.tracking, order: r.order || '', orderDate: r.orderDate || '', courier: r.courier || '', parcel: r.parcel || '',
      cod: r.cod ?? null, charges: r.charges ?? null, net: r.net ?? null, paid: Boolean(r.paid), paidOn: r.paidOn || '',
      ref: r.ref || '', source: r.source || '', error: r.error || '', checkedAt: r.checkedAt || '',
    })),
    postexOn: Boolean(postexToken()),
    progress: payProgress(),
    last: current().cache.payLast || null,
  };
}

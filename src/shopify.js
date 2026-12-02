import { config, current } from './config.js';
import { courierFromNumber } from './couriers.js';

// Each store's own access token (saved when the store installed the app)
async function getToken() {
  const c = current();
  if (!c.accessToken) throw new Error('Store is not connected. Open the app from Shopify admin once.');
  return c.accessToken;
}

export async function gql(query, variables = {}) {
  for (let attempt = 0; ; attempt++) {
    try { return await gqlOnce(query, variables); }
    catch (e) {
      // Shopify rate limit: wait a little and try again
      if (/THROTTLED/i.test(e.message) && attempt < 6) { await new Promise((r) => setTimeout(r, 1500 * (attempt + 1))); continue; }
      throw e;
    }
  }
}

async function gqlOnce(query, variables) {
  const token = await getToken();
  const res = await fetch(`https://${config.shop}/admin/api/${config.apiVersion}/graphql.json`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': token },
    body: JSON.stringify({ query, variables }),
  });
  const body = await res.json().catch(() => ({}));
  if (res.status === 401) current().onUnauthorized?.();
  if (!res.ok || body.errors) throw new Error(`Shopify API error: ${JSON.stringify(body.errors || body).slice(0, 500)}`);
  return body.data;
}

export async function shopName() {
  const d = await gql('{ shop { name myshopifyDomain } }');
  return d.shop;
}

// "VP-275478" -> 275478. Only the first group of digits counts (a suffix like "-2" must not change the number)
export const orderNumber = (name) => Number((String(name || '').match(/\d+/) || ['0'])[0]);
export const inRange = (name) => !config.startOrder || orderNumber(name) >= config.startOrder;

// Start date: the START_ORDER's date (so it is always included), else LOOKBACK_DAYS
async function sinceDate() {
  const cache = current().cache;
  const fallback = new Date(Date.now() - config.lookbackDays * 86400000).toISOString().slice(0, 10);
  if (!config.startOrder) return fallback;
  if (cache.startFor !== config.startOrder) {
    cache.startFor = config.startOrder;
    cache.startDate = null;
    try {
      // Order names can have a prefix (e.g. "VP-275478"): take it from the latest order
      const last = await gql(`{ orders(first:1, sortKey:CREATED_AT, reverse:true){ nodes{ name } } }`);
      const prefix = String(last.orders.nodes[0]?.name || '').replace(/\d+$/, '');
      for (const q of [...new Set([`name:${prefix}${config.startOrder}`, `name:${config.startOrder}`])]) {
        const d = await gql(`query($q:String!){ orders(first:5, query:$q){ nodes{ name createdAt } } }`, { q });
        const o = d.orders.nodes.find((n) => orderNumber(n.name) === config.startOrder);
        if (o) { cache.startDate = o.createdAt.slice(0, 10); break; }
      }
    } catch { /* use fallback */ }
  }
  return cache.startDate || fallback;
}

const candidateQuery = (since) => `created_at:>=${since} AND fulfillment_status:shipped AND -tag:'${config.returnTag}' AND -tag:'${config.deliveredTag}' AND -status:cancelled`;

// Orders BEFORE the start order that carry our Returned / Delivered tag (to check or undo by hand)
export async function ordersBeforeStart() {
  if (!config.startOrder) return { startOrder: 0, orders: [] };
  const q = `tag:'${config.returnTag}' OR tag:'${config.deliveredTag}'`;
  const out = [];
  let after = null;
  do {
    const d = await gql(
      `query($q:String!,$after:String){ orders(first:100, after:$after, query:$q, sortKey:CREATED_AT, reverse:true){
        pageInfo{ hasNextPage endCursor } nodes{ name createdAt tags note displayFinancialStatus cancelledAt } } }`,
      { q, after }
    );
    for (const o of d.orders.nodes) {
      if (inRange(o.name)) continue;
      out.push({
        order: o.name, date: o.createdAt.slice(0, 10),
        tag: o.tags.includes(config.returnTag) ? config.returnTag : config.deliveredTag,
        byApp: /Courier return:/.test(o.note || ''), payment: o.displayFinancialStatus, cancelled: Boolean(o.cancelledAt),
      });
    }
    after = d.orders.pageInfo.hasNextPage ? d.orders.pageInfo.endCursor : null;
  } while (after && out.length < 5000);
  return { startOrder: config.startOrder, orders: out };
}

// "Why is this order not checked?" (read only)
export async function orderCheck(name) {
  const clean = String(name || '').trim().replace(/^#/, '').replace(/[^A-Za-z0-9-]/g, '');
  if (!clean) throw new Error('Enter an order number');
  const since = await sinceDate();
  const d = await gql(
    `query($q:String!){ orders(first:5, query:$q){ nodes{ name createdAt cancelledAt closed displayFulfillmentStatus displayFinancialStatus tags
      fulfillments(first:10){ displayStatus trackingInfo(first:5){ number company } } } } }`,
    { q: `name:${clean}` }
  );
  const o = d.orders.nodes.find((n) => n.name.replace(/^#/, '').toUpperCase() === clean.toUpperCase()) || d.orders.nodes[0];
  if (!o) return { found: false, reasons: [`Order ${clean} not found in Shopify`] };
  const inList = await gql(`query($q:String!){ orders(first:1, query:$q){ nodes{ name } } }`, { q: `${candidateQuery(since)} AND name:${clean}` });
  const reasons = [];
  if (o.createdAt.slice(0, 10) < since) reasons.push(`Order date ${o.createdAt.slice(0, 10)} is before the start date ${since}`);
  if (!inRange(o.name)) reasons.push(`Order number is below the "Only from order number" setting (${config.startOrder})`);
  if (o.cancelledAt) reasons.push('Order is cancelled in Shopify');
  if (o.tags.includes(config.returnTag)) reasons.push(`Already tagged "${config.returnTag}"`);
  if (o.tags.includes(config.deliveredTag)) reasons.push(`Already tagged "${config.deliveredTag}"`);
  if (o.displayFulfillmentStatus !== 'FULFILLED') reasons.push(`Shopify fulfillment status is ${o.displayFulfillmentStatus} (only FULFILLED orders are checked)`);
  const tracks = o.fulfillments.flatMap((f) => f.trackingInfo).filter((t) => t.number);
  if (!tracks.length) reasons.push('No tracking number on the fulfillment');
  return {
    found: true, order: o.name, createdAt: o.createdAt, cancelled: Boolean(o.cancelledAt), closed: o.closed,
    fulfillment: o.displayFulfillmentStatus, financial: o.displayFinancialStatus, tags: o.tags, tracking: tracks,
    inCheckList: inList.orders.nodes.length > 0 && inRange(o.name), since, reasons,
  };
}

// Fulfilled orders (from START_ORDER onwards) that are not yet tagged
export async function listCandidateOrders() {
  const since = await sinceDate();
  const q = candidateQuery(since);
  const out = [];
  let after = null;
  do {
    const d = await gql(
      `query($q:String!,$after:String){ orders(first:100, after:$after, query:$q, sortKey:CREATED_AT, reverse:true){
        pageInfo{ hasNextPage endCursor }
        nodes{ id name createdAt displayFinancialStatus
          fulfillments(first:10){ id displayStatus trackingInfo(first:5){ number company } }
        } } }`,
      { q, after }
    );
    out.push(...d.orders.nodes.filter((o) => inRange(o.name)));
    after = d.orders.pageInfo.hasNextPage ? d.orders.pageInfo.endCursor : null;
  } while (after && out.length < 5000);
  return out;
}

async function orderDetails(id) {
  const d = await gql(
    `query($id:ID!){ order(id:$id){ id name displayFinancialStatus cancelledAt tags
      totalOutstandingSet{ shopMoney{ amount } }
      lineItems(first:100){ nodes{ id refundableQuantity } }
    } }`,
    { id }
  );
  return d.order;
}

// Restock location. fulfillment_orders scope na ho to error ki jagah bina location ke chalo.
async function restockLocation(id) {
  try {
    const d = await gql(
      `query($id:ID!){ order(id:$id){ fulfillmentOrders(first:10){ nodes{ assignedLocation{ location{ id } } } } } }`,
      { id }
    );
    const loc = d.order?.fulfillmentOrders?.nodes?.find((n) => n.assignedLocation?.location?.id);
    if (loc) return loc.assignedLocation.location.id;
  } catch { /* scope nahi */ }
  try {
    const d = await gql(`{ locations(first:1, query:"active:true"){ nodes{ id } } }`);
    return d.locations.nodes[0]?.id || null;
  } catch {
    return null;
  }
}

async function addTag(id, note, tag = config.returnTag) {
  const d = await gql(
    `mutation($id:ID!,$tags:[String!]!){ tagsAdd(id:$id, tags:$tags){ userErrors{ message } } }`,
    { id, tags: [tag] }
  );
  const errs = d.tagsAdd.userErrors;
  if (errs.length) throw new Error(errs.map((e) => e.message).join(', '));
  if (note) {
    await gql(
      `mutation($input:OrderInput!){ orderUpdate(input:$input){ userErrors{ message } } }`,
      { input: { id, note } }
    ).catch(() => {});
  }
}

/**
 * Order ko returned mark karo:
 * 1) Saare items ka refund (restock = RETURN). Paid order par paisa bhi refund hota hai,
 *    COD/unpaid par sirf items return hotay hain. Dono surat mein Shopify reports mein "Returns" mein minus hota hai.
 * 2) Agar refund na ho sakay (e.g. unpaid order par Shopify mana kare) to order cancel (restock) kar do.
 * 3) "Courier Returned" tag lagao.
 */
export async function markReturned(orderId, info) {
  const o = await orderDetails(orderId);
  if (!o) throw new Error('Order not found');
  // Safety: never touch orders before the start order
  if (!inRange(o.name)) return { action: 'skipped-before-start' };
  if (o.tags.includes(config.returnTag)) return { action: 'already-tagged' };
  const locationId = await restockLocation(orderId);
  const items = o.lineItems.nodes
    .filter((li) => li.refundableQuantity > 0)
    .map((li) => ({ lineItemId: li.id, quantity: li.refundableQuantity, restockType: 'RETURN', ...(locationId ? { locationId } : {}) }));
  const note = `Courier return: ${info.courier} ${info.tracking} status "${info.status}" (${new Date().toISOString().slice(0, 10)})`;

  if (config.dryRun) return { action: 'dry-run', wouldRefundItems: items.length, financial: o.displayFinancialStatus };

  let action = 'tag-only';
  if (items.length && !o.cancelledAt) {
    try {
      const isPaid = ['PAID', 'PARTIALLY_PAID', 'PARTIALLY_REFUNDED'].includes(o.displayFinancialStatus);
      let transactions = [];
      if (isPaid) {
        const s = await gql(
          `query($id:ID!,$items:[RefundLineItemInput!]){ order(id:$id){ suggestedRefund(refundLineItems:$items, refundShipping:true){
              suggestedTransactions{ gateway parentTransaction{ id } amountSet{ shopMoney{ amount } } } } } }`,
          { id: orderId, items: items.map(({ lineItemId, quantity }) => ({ lineItemId, quantity })) }
        );
        transactions = s.order.suggestedRefund.suggestedTransactions.map((t) => ({
          orderId, gateway: t.gateway, kind: 'REFUND', amount: t.amountSet.shopMoney.amount, parentId: t.parentTransaction?.id,
        }));
      }
      const r = await gql(
        `mutation($input:RefundInput!){ refundCreate(input:$input){ refund{ id } userErrors{ field message } } }`,
        { input: { orderId, note, notify: false, refundLineItems: items, shipping: { fullRefund: true }, transactions } }
      );
      if (r.refundCreate.userErrors.length) throw new Error(r.refundCreate.userErrors.map((e) => e.message).join(', '));
      action = isPaid ? 'refunded' : 'items-returned';
    } catch (refundErr) {
      const c = await gql(
        `mutation($id:ID!,$note:String){ orderCancel(orderId:$id, reason:OTHER, restock:true, notifyCustomer:false, staffNote:$note){
            orderCancelUserErrors{ message } } }`,
        { id: orderId, note }
      );
      const errs = c.orderCancel.orderCancelUserErrors;
      if (errs.length) throw new Error(`Refund failed: ${refundErr.message} | Cancel failed: ${errs.map((e) => e.message).join(', ')}`);
      action = 'cancelled';
    }
  }
  await addTag(orderId);
  return { action };
}

/**
 * Courier par Delivered: Shopify mein
 * 1) Fulfillment ko "Delivered" mark karo (customer ko email nahi jati)
 * 2) COD (Payment pending) order ho to "Paid" mark karo
 * 3) "Courier Delivered" tag lagao
 */
export async function markDelivered(order, fulfillment, info) {
  if (!inRange(order.name)) return { action: 'skipped-before-start' };
  const steps = [];
  const pending = ['PENDING', 'AUTHORIZED', 'PARTIALLY_PAID'].includes(order.displayFinancialStatus);
  const needDelivered = config.markFulfillmentDelivered && fulfillment?.id && fulfillment.displayStatus !== 'DELIVERED';
  if (config.dryRun) {
    return { action: 'dry-run-delivered', wouldMarkDelivered: Boolean(needDelivered), wouldMarkPaid: pending && config.markPaidOnDelivery };
  }
  if (needDelivered) {
    const r = await gql(
      `mutation($e:FulfillmentEventInput!){ fulfillmentEventCreate(fulfillmentEvent:$e){ userErrors{ message } } }`,
      { e: { fulfillmentId: fulfillment.id, status: 'DELIVERED', message: `${info.courier}: ${info.status}`, happenedAt: new Date().toISOString() } }
    );
    const errs = r.fulfillmentEventCreate.userErrors;
    if (errs.length) throw new Error('Mark delivered failed: ' + errs.map((e) => e.message).join(', '));
    steps.push('delivered');
  }
  if (pending && config.markPaidOnDelivery) {
    const r = await gql(
      `mutation($input:OrderMarkAsPaidInput!){ orderMarkAsPaid(input:$input){ userErrors{ message } } }`,
      { input: { id: order.id } }
    );
    const errs = r.orderMarkAsPaid.userErrors;
    if (errs.length) throw new Error('Mark paid failed: ' + errs.map((e) => e.message).join(', '));
    steps.push('paid');
  }
  await addTag(order.id, null, config.deliveredTag);
  return { action: steps.length ? 'delivered-' + steps.join('-') : 'delivered-tag' };
}

/**
 * Purane returned COD orders jin par shipping ki amount (e.g. Rs250) abhi bhi baqi hai:
 * shipping bhi return karo taake poori amount sales se minus ho jaye.
 */
export async function fixReturnedShipping() {
  const since = await sinceDate();
  const q = `created_at:>=${since} AND tag:'${config.returnTag}' AND financial_status:pending`;
  const d = await gql(
    `query($q:String!){ orders(first:100, query:$q){ nodes{ id name totalOutstandingSet{ shopMoney{ amount } } } } }`,
    { q }
  );
  const results = [];
  for (const o of d.orders.nodes) {
    if (!inRange(o.name)) continue;
    if (Number(o.totalOutstandingSet.shopMoney.amount) <= 0) continue;
    if (config.dryRun) { results.push({ order: o.name, action: 'dry-run-shipping', amount: o.totalOutstandingSet.shopMoney.amount }); continue; }
    try {
      const r = await gql(
        `mutation($input:RefundInput!){ refundCreate(input:$input){ refund{ id } userErrors{ message } } }`,
        { input: { orderId: o.id, notify: false, note: 'Courier return: shipping refunded', shipping: { fullRefund: true }, transactions: [] } }
      );
      const errs = r.refundCreate.userErrors;
      if (errs.length) throw new Error(errs.map((e) => e.message).join(', '));
      results.push({ order: o.name, action: 'shipping-returned', amount: o.totalOutstandingSet.shopMoney.amount });
    } catch (e) {
      results.push({ order: o.name, error: 'Shipping refund failed: ' + e.message });
    }
  }
  return results;
}

/**
 * Read-only product report: orders with a tag (e.g. "Courier Delivered") in a date range,
 * grouped by product with total quantity.
 */
// Friendly courier name from the fulfillment's tracking company (or an order tag)
function courierName(company, tags = [], number = '') {
  const match = (t) => {
    t = String(t || '').toLowerCase();
    if (/postex|post ex/.test(t)) return 'PostEx';
    if (/\bdex\b|daraz/.test(t)) return 'DEX';
    if (/m\s*[&\-.]?\s*p\b|mnp|mulphilog|muller|phipps/.test(t)) return 'M&P';
    return '';
  };
  return match(company) || match(tags.join(' ')) || ({ mnp: 'M&P', postex: 'PostEx', dex: 'DEX' }[courierFromNumber(number)]) || company || 'Other';
}

// Reports are cached for 10 minutes (and cleared after a check changes orders), so the boxes open fast
export function productReport(tag, from, to) {
  const cache = current().cache;
  cache.reports ||= new Map();
  const key = `${tag}|${from}|${to}`;
  const hit = cache.reports.get(key);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.promise;
  const promise = buildProductReport(tag, from, to);
  cache.reports.set(key, { at: Date.now(), promise });
  promise.catch(() => cache.reports.delete(key));
  return promise;
}

export function clearReportCache() {
  current().cache.reports?.clear();
}

async function buildProductReport(tag, from, to) {
  // Delivered report: tagged "Courier Delivered" OR Shopify delivery status "Delivered" (e.g. set by the courier's own app)
  const deliveredMode = tag === config.deliveredTag;
  const parts = deliveredMode
    ? [`fulfillment_status:shipped`, `-tag:'${config.returnTag}'`, `-status:cancelled`]
    : [`tag:'${String(tag).replace(/'/g, '')}'`];
  if (deliveredMode && !from) parts.push(`created_at:>=${await sinceDate()}`);
  if (/^\d{4}-\d{2}-\d{2}$/.test(from || '')) parts.push(`created_at:>=${from}`);
  if (/^\d{4}-\d{2}-\d{2}$/.test(to || '')) parts.push(`created_at:<=${to}T23:59:59`);
  const q = parts.join(' AND ');
  const products = new Map();
  const orders = [];
  let after = null;
  do {
    const d = await gql(
      `query($q:String!,$after:String){ orders(first:50, after:$after, query:$q, sortKey:CREATED_AT, reverse:true){
        pageInfo{ hasNextPage endCursor }
        nodes{ name createdAt tags fulfillments(first:2){ displayStatus trackingInfo(first:1){ number company } } lineItems(first:25){ nodes{ title variantTitle sku quantity } } } } }`,
      { q, after }
    );
    for (const o of d.orders.nodes) {
      if (deliveredMode && !o.tags.includes(config.deliveredTag) && !o.fulfillments.some((f) => f.displayStatus === 'DELIVERED')) continue;
      if (!inRange(o.name)) continue;
      const items = o.lineItems.nodes.map((li) => ({ product: li.variantTitle && li.variantTitle !== 'Default Title' ? `${li.title} - ${li.variantTitle}` : li.title, sku: li.sku || '', qty: li.quantity }));
      const ti = o.fulfillments.flatMap((f) => f.trackingInfo || []).find((t) => t.number || t.company) || {};
      orders.push({ order: o.name, date: o.createdAt.slice(0, 10), items, courier: courierName(ti.company, o.tags, ti.number), tracking: ti.number || '' });
      for (const it of items) {
        const k = it.product + '|' + it.sku;
        const p = products.get(k) || { product: it.product, sku: it.sku, qty: 0, orders: 0 };
        p.qty += it.qty; p.orders += 1;
        products.set(k, p);
      }
    }
    after = d.orders.pageInfo.hasNextPage ? d.orders.pageInfo.endCursor : null;
  } while (after && orders.length < 10000);
  return {
    tag: deliveredMode ? 'Courier Delivered or Shopify Delivered' : tag, from, to,
    totalOrders: orders.length,
    totalQty: [...products.values()].reduce((a, p) => a + p.qty, 0),
    products: [...products.values()].sort((a, b) => b.qty - a.qty),
    orders,
  };
}

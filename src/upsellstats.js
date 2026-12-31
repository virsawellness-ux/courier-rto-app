// Upsell results: items added from our "Frequently bought together" box or cart suggestions carry a hidden
// line item property _upsell (fbt / cart), so we can find them in Shopify orders. Read only.
import { config, current } from './config.js';
import { gql } from './shopify.js';

const day = (d) => d.toISOString().slice(0, 10);

export async function upsellStats(from, to) {
  const ctx = current();
  const key = `${from}|${to}`;
  if (ctx.upStats?.key === key && Date.now() - ctx.upStats.at < 10 * 60 * 1000) return ctx.upStats.data;
  const q = `created_at:>=${from} AND created_at:<=${to}T23:59:59`;
  const out = {
    from, to, orders: 0, upsellOrders: 0, items: 0, sales: 0, totalSales: 0, upsellOrderSales: 0,
    by: { fbt: { orders: 0, items: 0, sales: 0 }, cart: { orders: 0, items: 0, sales: 0 } },
    delivered: 0, returned: 0, cancelled: 0, products: {}, recent: [], capped: false,
  };
  let after = null, n = 0;
  do {
    const d = await gql(
      `query($q:String!,$after:String){ orders(first:25, after:$after, query:$q, sortKey:CREATED_AT, reverse:true){
        pageInfo{ hasNextPage endCursor }
        nodes{ name createdAt cancelledAt tags totalPriceSet{ shopMoney{ amount } }
          lineItems(first:20){ nodes{ name quantity customAttributes{ key value } discountedTotalSet{ shopMoney{ amount } } } } } } }`,
      { q, after }
    );
    for (const o of d.orders.nodes) {
      n++;
      const total = Number(o.totalPriceSet?.shopMoney?.amount || 0);
      if (!o.cancelledAt) { out.orders++; out.totalSales += total; }
      const ups = o.lineItems.nodes.map((li) => ({ li, src: (li.customAttributes || []).find((a) => a.key === '_upsell')?.value })).filter((x) => x.src);
      if (!ups.length) continue;
      if (o.cancelledAt) { out.cancelled++; continue; }
      out.upsellOrders++; out.upsellOrderSales += total;
      if (o.tags.includes(config.deliveredTag)) out.delivered++;
      if (o.tags.includes(config.returnTag)) out.returned++;
      const srcs = new Set();
      let amt = 0;
      for (const { li, src } of ups) {
        const s = src === 'cart' ? 'cart' : 'fbt', money = Number(li.discountedTotalSet?.shopMoney?.amount || 0);
        srcs.add(s); amt += money;
        out.items += li.quantity; out.sales += money;
        out.by[s].items += li.quantity; out.by[s].sales += money;
        const p = (out.products[li.name] ||= { product: li.name, qty: 0, sales: 0, fbt: 0, cart: 0 });
        p.qty += li.quantity; p.sales += money; p[s] += li.quantity;
      }
      for (const s of srcs) out.by[s].orders++;
      if (out.recent.length < 50) out.recent.push({ order: o.name, date: o.createdAt.slice(0, 10), items: ups.map((x) => `${x.li.name} x${x.li.quantity}`).join(', '), sales: amt, from: [...srcs].join(' + ') });
    }
    after = d.orders.pageInfo.hasNextPage ? d.orders.pageInfo.endCursor : null;
    if (after && n >= 2000) { out.capped = true; after = null; }
  } while (after);
  out.products = Object.values(out.products).sort((a, b) => b.sales - a.sales).slice(0, 30);
  ctx.upStats = { key, at: Date.now(), data: out };
  return out;
}

export function rangeFrom(q) {
  const ok = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '');
  if (ok(q.from) && ok(q.to)) return [q.from, q.to];
  const days = [1, 7, 30, 90].includes(Number(q.days)) ? Number(q.days) : 30;
  return [day(new Date(Date.now() - (days - 1) * 86400000)), day(new Date())];
}

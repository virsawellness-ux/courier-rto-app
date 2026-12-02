import { AsyncLocalStorage } from 'node:async_hooks';

const env = process.env;

// App-wide settings (same for every store). Set these on Render.
export const base = {
  clientId: env.SHOPIFY_CLIENT_ID || '',
  clientSecret: env.SHOPIFY_CLIENT_SECRET || '',
  apiVersion: env.SHOPIFY_API_VERSION || '2025-10',
  appUrl: (env.APP_URL || '').replace(/\/+$/, ''),
  databaseUrl: env.DATABASE_URL || '',
  encryptionKey: env.ENCRYPTION_KEY || '',
  cronSecret: env.CRON_SECRET || '',
  everyMinutes: Number(env.CHECK_EVERY_MINUTES || 60),
  port: Number(env.PORT || 3000),
  appName: env.APP_NAME || 'Courier RTO Manager',
  supportEmail: env.SUPPORT_EMAIL || '',
};

// Custom-distribution apps work for one store each, so every store gets its own Shopify app
// (same App URL). Main app = SHOPIFY_CLIENT_ID/SECRET, more in SHOPIFY_EXTRA_APPS as
// "clientId:secret,clientId:secret".
base.apps = [
  { id: base.clientId, secret: base.clientSecret },
  ...String(env.SHOPIFY_EXTRA_APPS || '').split(',').map((x) => x.trim()).filter(Boolean).map((x) => {
    const [id, ...rest] = x.split(':');
    return { id: id.trim(), secret: rest.join(':').trim() };
  }),
].filter((a) => a.id && a.secret);

// Default settings for a newly installed store. Every merchant can change these on the Settings page.
export const DEFAULT_SETTINGS = {
  dryRun: true,
  lookbackDays: 30,
  startOrder: 0,
  returnTag: 'Courier Returned',
  deliveredTag: 'Courier Delivered',
  markDelivered: true,
  markPaidOnDelivery: false,
  markFulfillmentDelivered: false,
  returnKeywords: 'returned,rto,return to shipper,return to origin,delivered to shipper,delivered to origin',
  couriers: {
    postex: {
      enabled: false,
      token: '',
      trackUrl: 'https://api.postex.pk/services/integration/api/order/v1/track-order/{tn}',
      method: 'GET',
      headers: '{"token":"{token}"}',
      body: '',
      statusPath: 'dist.transactionStatus',
    },
    // M&P public CN tracking API (COD API manual v2025022404, section 6.1): no key needed
    mnp: {
      enabled: false, token: '', username: '', password: '',
      trackUrl: 'https://tracking.mulphilog.com.pk/api/CNTracking?consignment={tn}&id=4',
      method: 'GET', headers: '{}', body: '',
      statusPath: '0.tracking_Details.0.CNTrackingDetail.-1.TrackingStatus',
    },
    dex: { enabled: false, token: '', username: '', password: '', trackUrl: '', method: 'GET', headers: '{"Authorization":"Bearer {token}"}', body: '', statusPath: '' },
  },
};

export const COURIER_INFO = {
  postex: { name: 'PostEx', aliases: ['postex', 'post ex'] },
  mnp: { name: 'M&P', aliases: ['m&p', 'mnp', 'm & p', 'm-p', 'm.p', 'muller', 'phipps', 'mulphilog'] },
  dex: { name: 'DEX', aliases: ['dex', 'daraz'] },
};

export const SECRET_FIELDS = ['token', 'username', 'password'];

// Merge saved settings over the defaults (deep for couriers)
export function mergeSettings(saved = {}) {
  const s = { ...DEFAULT_SETTINGS, ...saved, couriers: {} };
  for (const k of Object.keys(DEFAULT_SETTINGS.couriers)) {
    const c = { ...DEFAULT_SETTINGS.couriers[k], ...(saved.couriers?.[k] || {}) };
    // Empty URL / status field = use our built-in default for that courier
    for (const f of ['trackUrl', 'statusPath']) if (!c[f]) c[f] = DEFAULT_SETTINGS.couriers[k][f];
    s.couriers[k] = c;
  }
  return s;
}

// The store currently being worked on (set with runForShop)
export const als = new AsyncLocalStorage();
export const current = () => {
  const c = als.getStore();
  if (!c) throw new Error('No store selected');
  return c;
};

export function runForShop(ctx, fn) {
  return als.run(ctx, fn);
}

const n = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);

// `config.x` gives the app-wide value, or the current store's setting
export const config = new Proxy({}, {
  get(_t, k) {
    if (k in base) return base[k];
    const c = current();
    const s = c.settings;
    switch (k) {
      case 'shop': return c.shop;
      case 'lookbackDays': return n(s.lookbackDays, 30);
      case 'startOrder': return n(String(s.startOrder ?? '').replace(/\D/g, '') || 0, 0);
      case 'returnKeywords': return String(s.returnKeywords || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
      default: return s[k];
    }
  },
});

// Couriers of the current store, in the shape couriers.js expects
export function getCouriers() {
  const s = current().settings;
  return Object.entries(COURIER_INFO).map(([key, info]) => {
    const c = s.couriers[key] || {};
    let headers = {};
    try { headers = JSON.parse(c.headers || '{}'); } catch { headers = {}; }
    return {
      key, name: info.name, aliases: info.aliases,
      enabled: Boolean(c.enabled),
      method: String(c.method || 'GET').toUpperCase(),
      body: c.body || '',
      trackUrl: c.trackUrl || '',
      headers,
      statusPath: c.statusPath || '',
      secrets: { token: c.token || '', username: c.username || '', password: c.password || '' },
    };
  });
}

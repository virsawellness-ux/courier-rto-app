# Courier RTO Manager (multi-store)

Shopify app jo PostEx, M&P aur DEX ke Delivered / Returned status ko Shopify orders par lagati hai.
Ye version **kai stores** ke liye hai: har store install karta hai, aur apni courier keys khud Settings page par daalta hai.
Purani Virsa wali app (virsa-rto-app) alag hai aur waisi hi chalti rahegi.

## Kya kya hai
- **Install**: store app kholta hai to Shopify "token exchange" se us store ka apna token mil jata hai (Shopify managed install).
- **Database**: har store ka token aur settings (courier keys bhi) encrypted save hoti hain. Postgres (Neon free) chahiye.
- **Settings page**: Apps > Courier RTO Manager > Settings. Courier on/off, API key, test mode, tags.
- **Hourly check**: `/cron?key=CRON_SECRET` har store ko ek ek kar ke check karta hai.
- **Webhooks**: `/webhooks` (app/uninstalled, shop/redact, customers/data_request, customers/redact).
- **Privacy policy**: `/privacy`.
- Naya store hamesha **Test mode** mein shuru hota hai.

## Naya store kaise add karein (custom link)
Shopify ka custom link sirf **ek store** par chalta hai. Is liye har store ke liye:
1. Shopify Partners mein nayi app banayein (wahi App URL aur scopes).
2. Distribution > Custom distribution > us store ka `xxx.myshopify.com` daalein > link banayein.
3. Us app ka Client ID aur Secret Render ke `SHOPIFY_EXTRA_APPS` mein `id:secret` jor dein (comma se alag), aur save karein.
4. Link store wale ko bhej dein. Wo install kare, phir Settings mein apni courier keys daale.
Code mein koi tabdeeli nahi chahiye. App Store par jane ke baad ek hi app sab ke liye kaafi hogi.

## Shopify app settings (Dev Dashboard version)
- App URL: `https://<render-link>/`
- Embedded: on
- Scopes: `read_orders,write_orders,read_fulfillments,write_fulfillments,read_locations,read_merchant_managed_fulfillment_orders`
- Legacy install flow: off (managed install)
- Compliance webhooks URL (App Store ke liye): `https://<render-link>/webhooks`

## Environment variables
`.env.example` dekhein.

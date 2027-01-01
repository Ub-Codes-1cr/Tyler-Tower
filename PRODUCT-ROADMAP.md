# Product roadmap - `Tyler-Tower`

**Positioning:** Write a single paid-grade positioning line for `Tyler-Tower` that names the buyer, the exact outcome, and why the JavaScript implementation beats a generic alternative; put it in the README hero and the Freebuff landing page above the fold.

## Shipped in code (automatic)
- Static landing + pricing + demo on Freebuff / Cloudflare Pages (`site/`)
- Cookie-less analytics hook, SEO, OG image, sitemap, security headers
- Serverless checkout / lead / license API stub (`serverless/cloudflare-worker/`)
- Plan & entitlement engine (`monetization/config.json`, `monetization/entitlements.mjs`)
- In-app Pro banner, license activation, offline notice, 7-day trial (`monetization/app-banner.js`)
- Docs, legal pages, CI/deploy workflows, issue templates, smoke tests
- Full 25-change log: `docs/25-changes-implemented.md`

## Pro features tailored to this repo
- Cloud-synced settings & link backups
- Unlimited custom themes and layouts
- Priority provider requests with fast-track shipping
- Cloud sync and encrypted backups

## Manual steps before taking real money
1. Create Stripe/Lemon Squeezy Pro Monthly ($19), Pro Yearly ($149), Team ($49) products.
2. Set `STRIPE_URL_PRO_MONTHLY`, `STRIPE_URL_PRO_YEARLY`, `STRIPE_URL_TEAM` in the Cloudflare Worker (`serverless/cloudflare-worker/wrangler.toml`) and update `monetization/config.json` checkout URLs.
3. Deploy the Worker: `npx wrangler deploy` inside `serverless/cloudflare-worker/`.
4. Add `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` to GitHub repo secrets, then push to `site/` deploy via `.github/workflows/deploy-site.yml` (or point Freebuff at `site/`).
5. Replace the placeholder license prefix `TYLE-` with signed tokens backed by Cloudflare KV when volume justifies it.
6. Record the launch in `docs/revenue-log.md` (target: 100 visits / 10 signups / 3 paid checkouts in 30 days).

Support: ubada.devops@gmail.com | 14-day refund on first payment.

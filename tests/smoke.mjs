import fs from 'node:fs';
const required = ['site/index.html','site/pricing.html','site/og.svg','site/sitemap.xml','site/_redirects','PRIVACY.md','TERMS.md','docs/quickstart.md','docs/revenue-log.md','serverless/cloudflare-worker/worker.js','site/demo.html','monetization/config.json','monetization/entitlements.mjs','monetization/app-banner.js','docs/25-changes-implemented.md','PRODUCT-ROADMAP.md','docs/PRO-FEATURES.md','monetization/pro-features.mjs','monetization/pro-tools.js','monetization/pro-tools.css'];
let ok = true;
for (const f of required) {
  if (!fs.existsSync(f)) { console.error('MISSING', f); ok = false; }
}
if (!ok) process.exit(1);
console.log('smoke ok:', required.length, 'monetization files present');

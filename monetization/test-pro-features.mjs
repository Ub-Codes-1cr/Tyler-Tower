import { selftest } from './pro-features.mjs';
const r = selftest();
const ok = Object.values(r).every(Boolean);
console.log(ok ? 'pro-features selftest OK' : 'FAILED', r);
process.exit(ok ? 0 : 1);

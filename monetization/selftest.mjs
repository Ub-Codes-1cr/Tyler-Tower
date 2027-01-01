import { selftest } from './entitlements.mjs';
const r = selftest();
const ok = r.free_sync === false && r.activation_ok === true && r.pro_sync === true && r.export_ok === true;
console.log(ok ? 'entitlements selftest OK' : 'FAILED', r);
process.exit(ok ? 0 : 1);

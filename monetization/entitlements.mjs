/**
 * Repo monetization entitlement engine (zero dependencies, browser + Node).
 * Reads monetization/config.json; stores state in localStorage when available.
 * Public API: getState, canUse, checkLimit, activateLicense, exportData, importData, reset, selftest
 */
export const STORAGE_KEY = 'ubm-entitlement-v2';

export function loadConfig(override) {
  if (override) return override;
  if (typeof window !== 'undefined' && window.__UBM_CONFIG__) return window.__UBM_CONFIG__;
  return {
    plans: {
      free: { limits: { exports_per_day: 1, presets: 3, seats: 1, sync: false } },
      pro: { price_monthly_usd: 19, trial_days: 7, limits: { exports_per_day: -1, presets: -1, seats: 1, sync: true } },
      team: { price_monthly_usd: 49, limits: { exports_per_day: -1, presets: -1, seats: 10, sync: true } }
    },
    license: { prefix: 'UBPR-', offline_grace_days: 7 },
    checkout: { pro_monthly: '#pricing' }
  };
}

const MEMORY_STORE = (function () {
  const map = new Map();
  return {
    getItem: k => map.has(k) ? map.get(k) : null,
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: k => map.delete(k)
  };
})();

function store() {
  try {
    if (typeof localStorage !== 'undefined' && localStorage) return localStorage;
  } catch { /* blocked or unavailable */ }
  return MEMORY_STORE;
}

export function getState(config) {
  const cfg = loadConfig(config);
  let raw = null;
  const s = store();
  if (s) { try { raw = JSON.parse(s.getItem(STORAGE_KEY) || 'null'); } catch { raw = null; } }
  const state = Object.assign({
    plan: 'free',
    licenseKey: '',
    licensePlan: null,
    activatedAt: null,
    trialStartedAt: null,
    exportsToday: 0,
    exportDay: new Date().toISOString().slice(0, 10),
    firstActionAt: null
  }, raw || {});
  if (state.exportDay !== new Date().toISOString().slice(0, 10)) {
    state.exportDay = new Date().toISOString().slice(0, 10);
    state.exportsToday = 0;
    saveState(state);
  }
  return { state, config: cfg };
}

export function saveState(state) {
  const s = store();
  if (s) { try { s.setItem(STORAGE_KEY, JSON.stringify(state)); } catch { /* private mode */ } }
  return state;
}

export function effectivePlan(state, config) {
  const cfg = loadConfig(config);
  if (state.plan === 'pro' || state.plan === 'team') return state.plan;
  if (state.licensePlan === 'pro' || state.licensePlan === 'team') return state.licensePlan;
  const trialDays = (cfg.plans.pro && cfg.plans.pro.trial_days) || 7;
  if (state.trialStartedAt) {
    const elapsed = (Date.now() - Number(state.trialStartedAt)) / 86400000;
    if (elapsed < trialDays) return 'pro';
  }
  return 'free';
}

export function canUse(feature, config) {
  const { state, config: cfg } = getState(config);
  const plan = effectivePlan(state, cfg);
  const limits = (cfg.plans[plan] && cfg.plans[plan].limits) || {};
  if (feature === 'sync') return !!limits.sync;
  if (feature === 'unlimited_exports') return limits.exports_per_day === -1;
  if (feature === 'team_seats') return (limits.seats || 1) > 1;
  if (feature === 'presets') return limits.presets === -1;
  return plan !== 'free';
}

export function checkLimit(kind, config) {
  const { state, config: cfg } = getState(config);
  const plan = effectivePlan(state, cfg);
  const limits = (cfg.plans[plan] && cfg.plans[plan].limits) || {};
  if (kind === 'export') {
    const cap = limits.exports_per_day;
    if (cap === -1) return { ok: true, plan, remaining: -1 };
    if (state.exportsToday >= cap) return { ok: false, plan, remaining: 0, reason: 'daily free export limit reached' };
    state.exportsToday += 1;
    saveState(state);
    return { ok: true, plan, remaining: cap - state.exportsToday };
  }
  if (kind === 'preset') {
    const cap = limits.presets;
    return { ok: cap === -1 || cap > 0, plan, remaining: cap };
  }
  return { ok: true, plan, remaining: -1 };
}

export function activateLicense(key, config) {
  const cfg = loadConfig(config);
  const clean = String(key || '').trim().toUpperCase();
  const prefix = (cfg.license && cfg.license.prefix) || 'UBPR-';
  const valid = clean.startsWith(prefix) && clean.length >= prefix.length + 8;
  if (!valid) return { ok: false, message: 'Invalid key. Format: ' + prefix + 'XXXXXXXX' };
  const plan = clean.endsWith('-TEAM') ? 'team' : 'pro';
  const { state } = getState(cfg);
  state.plan = plan;
  state.licenseKey = clean;
  state.licensePlan = plan;
  state.activatedAt = new Date().toISOString();
  saveState(state);
  return { ok: true, plan, message: 'Activated ' + plan + ' (offline-friendly license).' };
}

export function startTrial(config) {
  const cfg = loadConfig(config);
  const { state } = getState(cfg);
  if (!state.trialStartedAt) {
    state.trialStartedAt = Date.now();
    saveState(state);
  }
  return effectivePlan(state, cfg);
}

export function markFirstAction(config) {
  const { state } = getState(config);
  if (!state.firstActionAt) { state.firstActionAt = new Date().toISOString(); saveState(state); }
  return state.firstActionAt;
}

export function exportData(data, config) {
  const check = checkLimit('export', config);
  if (!check.ok) return { ok: false, reason: check.reason, checkout: loadConfig(config).checkout };
  return { ok: true, filename: 'ubm-export-' + new Date().toISOString().slice(0, 10) + '.json',
           payload: JSON.stringify({ exported_at: new Date().toISOString(), plan: check.plan, data }, null, 2) };
}

export function importData(jsonText) {
  try { return { ok: true, data: JSON.parse(jsonText) }; }
  catch (e) { return { ok: false, reason: 'Invalid JSON: ' + e.message }; }
}

export function reset() {
  const s = store();
  if (s) { try { s.removeItem(STORAGE_KEY); } catch { /* ignore */ } }
  return true;
}

export function selftest() {
  reset();
  const a = canUse('sync');
  const b = activateLicense('UBPR-12345678');
  const c = canUse('sync');
  const d = exportData({ hello: 'world' });
  reset();
  return { free_sync: a, activation_ok: b.ok, pro_sync: c, export_ok: d.ok };
}

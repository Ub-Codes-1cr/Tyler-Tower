/**
 * Working Pro feature library (zero dependencies, browser + Node).
 * Provides data snapshot, CSV/JSON export, saved presets, usage stats, and plan checks.
 */
export const DATA_KEY = 'ubm-app-data-v3';
export const PRESET_KEY = 'ubm-presets-v3';
export const USAGE_KEY = 'ubm-usage-v3';
export const ENT_KEY = 'ubm-entitlement-v2';

const MEM = new Map();
function backing() {
  try { if (typeof localStorage !== 'undefined' && localStorage) return localStorage; } catch {}
  return { getItem: k => MEM.has(k) ? MEM.get(k) : null,
           setItem: (k, v) => MEM.set(k, String(v)),
           removeItem: k => MEM.delete(k) };
}
function readJSON(key, fallback) {
  try { return JSON.parse(backing().getItem(key) || 'null') ?? fallback; } catch { return fallback; }
}
function writeJSON(key, value) {
  try { backing().setItem(key, JSON.stringify(value)); } catch {}
  return value;
}
export function today() { return new Date().toISOString().slice(0, 10); }

export function snapshot(extra = {}) {
  const store = backing();
  const data = {};
  try {
    for (let i = 0; i < store.length; i++) {
      const k = store.key(i);
      if (k && !k.startsWith('ubm-')) {
        try { data[k] = JSON.parse(store.getItem(k)); } catch { data[k] = store.getItem(k); }
      }
    }
  } catch { /* non-browser store */ }
  return {
    app: (typeof globalThis !== 'undefined' && globalThis.__UBM_CONFIG__ && globalThis.__UBM_CONFIG__.repo) || 'app',
    exported_at: new Date().toISOString(),
    plan: effectivePlan(),
    data: Object.keys(data).length ? data : extra,
  };
}

export function csvCell(v) {
  const s = typeof v === 'string' ? v : JSON.stringify(v ?? '');
  return '"' + String(s).replace(/"/g, '""') + '"';
}

export function toCSV(snap) {
  const entries = Object.entries(snap.data || {});
  const rows = [['key', 'value', 'exported_at', 'plan']];
  for (const [k, v] of entries) {
    rows.push([k, typeof v === 'string' ? v : JSON.stringify(v), snap.exported_at, snap.plan]);
  }
  if (entries.length === 0) rows.push(['(empty)', 'No local app data yet', snap.exported_at, snap.plan]);
  return rows.map(r => r.map(csvCell).join(',')).join('\r\n');
}

export function effectivePlan() {
  const e = readJSON(ENT_KEY, {});
  if (e.plan === 'pro' || e.plan === 'team') return e.plan;
  const days = (globalThis.__UBM_CONFIG__?.plans?.pro?.trial_days) || 7;
  if (e.trialStartedAt && (Date.now() - Number(e.trialStartedAt)) / 86400000 < days) return 'pro (trial)';
  return 'free';
}

export function checkDailyLimit(kind = 'export', cap = 1) {
  const plan = effectivePlan();
  if (plan !== 'free') return { ok: true, plan, remaining: -1 };
  const u = readJSON(USAGE_KEY, {});
  const d = today();
  if (u.day !== d) { u.day = d; u.counts = {}; }
  const n = (u.counts[kind] || 0);
  if (n >= cap) return { ok: false, plan, remaining: 0 };
  u.counts[kind] = n + 1;
  writeJSON(USAGE_KEY, u);
  return { ok: true, plan, remaining: cap - u.counts[kind] };
}

export function usageStats() {
  const u = readJSON(USAGE_KEY, { day: today(), counts: {} });
  return { day: u.day, counts: u.counts || {}, plan: effectivePlan(),
           total: Object.values(u.counts || {}).reduce((a, b) => a + b, 0) };
}

export function savePreset(name, value) {
  const list = readJSON(PRESET_KEY, []);
  const item = { id: Date.now().toString(36), name: String(name || '').trim() || 'Untitled',
                 value, created_at: new Date().toISOString() };
  list.push(item);
  writeJSON(PRESET_KEY, list);
  return item;
}
export function listPresets() { return readJSON(PRESET_KEY, []); }
export function deletePreset(id) {
  const next = listPresets().filter(p => p.id !== id);
  writeJSON(PRESET_KEY, next);
  return next;
}

export function exportFile(format = 'json', extra = {}) {
  const check = checkDailyLimit('export', 1);
  if (!check.ok) return { ok: false, reason: 'Free tier export limit reached. Start the 7-day Pro trial or upgrade.' };
  const snap = snapshot(extra);
  return {
    ok: true,
    filename: `${snap.app}-backup-${today()}.${format === 'csv' ? 'csv' : 'json'}`,
    content: format === 'csv' ? toCSV(snap) : JSON.stringify(snap, null, 2),
    plan: check.plan,
  };
}

export function selftest() {
  try {
    backing().removeItem(PRESET_KEY);
    backing().removeItem(USAGE_KEY);
    backing().removeItem(ENT_KEY);
    const p = savePreset('Test preset', { a: 1 });
    const presets = listPresets();
    const e = exportFile('csv', { hello: 'world' });
    const csvOk = e.ok && e.content.includes('hello');
    const stats = usageStats();
    const second = exportFile('json', { hello: 'again' });
    deletePreset(p.id);
    return { preset_ok: presets.length === 1 && listPresets().length === 0,
             csv_ok: csvOk, limit_enforced: !second.ok, stats_ok: stats.total >= 1 };
  } finally {
    backing().removeItem(PRESET_KEY);
    backing().removeItem(USAGE_KEY);
    backing().removeItem(ENT_KEY);
  }
}

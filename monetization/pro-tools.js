/* Working Pro Tools panel for Tyler-Tower: JSON/CSV export, import, presets, usage, license. */
(function () {
  if (window.__UBM_TOOLS__) return;
  window.__UBM_TOOLS__ = true;
  var cfg = window.__UBM_CONFIG__ || {};
  var ENT = 'ubm-entitlement-v2', PRESETS = 'ubm-presets-v3', USAGE = 'ubm-usage-v3';
  var PREFIX = (cfg.license && cfg.license.prefix) || 'UBPR-';
  var CHECKOUT = (cfg.checkout && cfg.checkout.pro_monthly) || './pricing.html';
  var SUPPORT = cfg.support_email || 'ubada.devops@gmail.com';
  var PRO_FEATURES = ["Cloud-synced settings & link backups", "Unlimited custom themes and layouts", "Priority provider requests with fast-track shipping", "Cloud sync and encrypted backups"];

  function get(k, f) { try { return JSON.parse(localStorage.getItem(k) || 'null') ?? f; } catch { return f; } }
  function set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} }
  function today() { return new Date().toISOString().slice(0, 10); }
  function plan() {
    var e = get(ENT, {});
    if (e.plan === 'pro' || e.plan === 'team') return e.plan;
    var d = (cfg.plans && cfg.plans.pro && cfg.plans.pro.trial_days) || 7;
    if (e.trialStartedAt && (Date.now() - Number(e.trialStartedAt)) / 86400000 < d) return 'pro (trial)';
    return 'free';
  }
  function appData() {
    var out = {};
    try {
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (k && k.indexOf('ubm-') !== 0) {
          try { out[k] = JSON.parse(localStorage.getItem(k)); } catch { out[k] = localStorage.getItem(k); }
        }
      }
    } catch {}
    return out;
  }
  function csvCell(v) { var s = typeof v === 'string' ? v : JSON.stringify(v == null ? '' : v); return '"' + s.replace(/"/g, '""') + '"'; }
  function snapshot() { return { app: 'Tyler-Tower', exported_at: new Date().toISOString(), plan: plan(), data: appData() }; }
  function toCSV(s) {
    var rows = [['key', 'value', 'exported_at', 'plan']];
    var entries = Object.entries(s.data || {});
    if (!entries.length) rows.push(['(empty)', 'No local app data yet', s.exported_at, s.plan]);
    entries.forEach(function (e) { rows.push([e[0], typeof e[1] === 'string' ? e[1] : JSON.stringify(e[1]), s.exported_at, s.plan]); });
    return rows.map(function (r) { return r.map(csvCell).join(','); }).join('\r\n');
  }
  function canExport() {
    if (plan() !== 'free') return true;
    var u = get(USAGE, { day: today(), counts: {} });
    if (u.day !== today()) u = { day: today(), counts: {} };
    if ((u.counts.export || 0) >= 1) return false;
    u.counts.export = (u.counts.export || 0) + 1;
    set(USAGE, u);
    return true;
  }
  function download(name, text, mime) {
    try {
      var blob = new Blob([text], { type: mime });
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
      return true;
    } catch { return false; }
  }
  function toast(msg) {
    var t = document.getElementById('ubm-tools-toast');
    if (!t) { t = document.createElement('div'); t.id = 'ubm-tools-toast'; t.className = 'ubm-tools-toast'; t.setAttribute('role', 'status'); t.setAttribute('aria-live', 'polite'); document.body.appendChild(t); }
    t.textContent = msg;
    clearTimeout(window.__UBM_TOAST_TIMER__);
    window.__UBM_TOAST_TIMER__ = setTimeout(function () { if (t.parentNode) t.remove(); }, 4500);
  }
  function renderPresets() {
    var box = document.getElementById('ubm-preset-list');
    if (!box) return;
    var list = get(PRESETS, []);
    if (!list.length) { box.innerHTML = '<p class="ubmt-muted">No saved presets yet. Save your current local state above.</p>'; return; }
    box.innerHTML = list.map(function (p) {
      return '<div class="ubmt-row"><span>' + esc(p.name) + '</span><span class="ubmt-muted">' + esc(String(p.created_at || '').slice(0, 10)) + '</span>' +
        '<button type="button" class="ubmt-btn" data-ubmt="apply" data-id="' + esc(p.id) + '">Apply</button>' +
        '<button type="button" class="ubmt-btn" data-ubmt="delpreset" data-id="' + esc(p.id) + '">Delete</button></div>';
    }).join('');
  }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]; }); }
  function statsText() {
    var u = get(USAGE, { day: today(), counts: {} });
    var total = Object.keys(u.counts || {}).reduce(function (a, k) { return a + u.counts[k]; }, 0);
    return 'Plan: ' + plan() + ' | Exports today: ' + (u.counts.export || 0) + ' | Actions logged: ' + total;
  }
  function panel() {
    var old = document.getElementById('ubm-tools-panel');
    if (old) { old.remove(); return; }
    var d = document.createElement('section');
    d.id = 'ubm-tools-panel'; d.className = 'ubmt-panel';
    d.setAttribute('role', 'dialog'); d.setAttribute('aria-modal', 'true'); d.setAttribute('aria-label', 'Tyler-Tower Pro Tools');
    d.innerHTML =
      '<div class="ubmt-head"><strong>Tyler-Tower Pro Tools</strong><button type="button" class="ubmt-btn" data-ubmt="close" aria-label="Close">\u00d7</button></div>' +
      '<div class="ubmt-body">' +
      '<p class="ubmt-muted">Plan: <strong id="ubmt-plan">' + plan() + '</strong></p>' +
      '<div class="ubmt-group"><strong>Export your data</strong>' +
      '<div class="ubmt-actions"><button type="button" class="ubmt-btn primary" data-ubmt="json">Download JSON</button>' +
      '<button type="button" class="ubmt-btn" data-ubmt="csv">Download CSV</button></div>' +
      '<p class="ubmt-muted">Free: 1 export/day. Pro and Team: unlimited exports.</p></div>' +
      '<div class="ubmt-group"><strong>Import a backup</strong>' +
      '<input id="ubmt-file" type="file" accept=".json,application/json" aria-label="Backup JSON file">' +
      '<button type="button" class="ubmt-btn" data-ubmt="import">Import JSON</button></div>' +
      '<div class="ubmt-group"><strong>Saved presets</strong>' +
      '<div class="ubmt-actions"><input id="ubmt-name" type="text" placeholder="Preset name" aria-label="Preset name">' +
      '<button type="button" class="ubmt-btn" data-ubmt="savepreset">Save current state</button></div>' +
      '<div id="ubm-preset-list"></div></div>' +
      '<div class="ubmt-group"><strong>Usage &amp; license</strong>' +
      '<p id="ubmt-stats" class="ubmt-muted">' + statsText() + '</p>' +
      '<div class="ubmt-actions"><input id="ubmt-key" type="text" placeholder="' + PREFIX + 'XXXXXXXX" aria-label="License key">' +
      '<button type="button" class="ubmt-btn primary" data-ubmt="license">Activate</button>' +
      '<a class="ubmt-btn" href="' + CHECKOUT + '">Get Pro</a></div>' +
      '<p class="ubmt-muted">Support: <a href="mailto:' + SUPPORT + '">' + SUPPORT + '</a></p></div>' +
      '<div class="ubmt-group"><strong>Pro features in this repo</strong><ul>' +
      PRO_FEATURES.map(function (f) { return '<li>' + esc(f) + '</li>'; }).join('') + '</ul></div>' +
      '</div>';
    document.body.appendChild(d);
    renderPresets();
    var inp = d.querySelector('#ubmt-key'); if (inp) inp.focus();
  }
  function init() {
    var css = document.createElement('link'); css.rel = 'stylesheet';
    var base = (document.currentScript && document.currentScript.src) ? document.currentScript.src.replace(/[^/]+$/, '') : 'monetization/';
    css.href = base + 'pro-tools.css'; document.head.appendChild(css);
    var btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'ubmt-fab'; btn.textContent = 'Pro Tools';
    btn.setAttribute('aria-label', 'Open Tyler-Tower Pro Tools');
    btn.addEventListener('click', panel);
    document.body.appendChild(btn);
    document.addEventListener('click', function (e) {
      var t = e.target.closest && e.target.closest('[data-ubmt]');
      if (!t) return;
      var a = t.getAttribute('data-ubmt');
      if (a === 'close') { var p = document.getElementById('ubm-tools-panel'); if (p) p.remove(); }
      else if (a === 'json' || a === 'csv') {
        if (!canExport()) { toast('Free export limit reached. Start the 7-day Pro trial or upgrade.'); return; }
        var s = snapshot(), fmt = a === 'csv' ? 'csv' : 'json';
        var ok = download('Tyler-Tower-backup-' + today() + '.' + fmt, fmt === 'csv' ? toCSV(s) : JSON.stringify(s, null, 2), fmt === 'csv' ? 'text/csv' : 'application/json');
        toast(ok ? 'Exported ' + fmt.toUpperCase() + ' backup.' : 'Download blocked by browser settings.');
      } else if (a === 'import') {
        var f = document.getElementById('ubmt-file');
        if (!f || !f.files || !f.files[0]) { toast('Choose a JSON backup first.'); return; }
        var fr = new FileReader();
        fr.onload = function () {
          try {
            var obj = JSON.parse(String(fr.result));
            var data = obj && obj.data ? obj.data : obj;
            if (plan() === 'free') { toast('Import/restore is a Pro feature. Start the 7-day trial.'); return; }
            Object.keys(data).forEach(function (k) { try { localStorage.setItem(k, typeof data[k] === 'string' ? data[k] : JSON.stringify(data[k])); } catch {} });
            toast('Import complete: ' + Object.keys(data).length + ' entries restored.');
          } catch (err) { toast('Invalid backup JSON.'); }
        };
        fr.readAsText(f.files[0]);
      } else if (a === 'savepreset') {
        var nm = (document.getElementById('ubmt-name') || {}).value || '';
        var list = get(PRESETS, []);
        list.push({ id: Date.now().toString(36), name: nm.trim() || 'Preset ' + (list.length + 1), value: appData(), created_at: new Date().toISOString() });
        set(PRESETS, list); renderPresets(); toast('Preset saved.');
      } else if (a === 'apply' || a === 'delpreset') {
        var id = t.getAttribute('data-id'), list2 = get(PRESETS, []);
        var item = list2.find(function (p) { return p.id === id; });
        if (a === 'delpreset') { set(PRESETS, list2.filter(function (p) { return p.id !== id; })); renderPresets(); toast('Preset deleted.'); }
        else if (item) {
          if (plan() === 'free') { toast('Applying presets is a Pro feature. Start the 7-day trial.'); return; }
          Object.keys(item.value || {}).forEach(function (k) { try { localStorage.setItem(k, typeof item.value[k] === 'string' ? item.value[k] : JSON.stringify(item.value[k])); } catch {} });
          toast('Applied preset: ' + item.name);
        }
      } else if (a === 'license') {
        var v = ((document.getElementById('ubmt-key') || {}).value || '').trim().toUpperCase();
        if (v.indexOf(PREFIX) === 0 && v.length >= PREFIX.length + 8) {
          var st = get(ENT, {}); st.plan = v.slice(-5) === '-TEAM' ? 'team' : 'pro'; st.licenseKey = v; st.licensePlan = st.plan; st.activatedAt = new Date().toISOString();
          set(ENT, st); toast('License activated: ' + st.plan);
          var pl = document.getElementById('ubmt-plan'); if (pl) pl.textContent = st.plan;
          var stat = document.getElementById('ubmt-stats'); if (stat) stat.textContent = statsText();
        } else toast('Invalid key. Format: ' + PREFIX + 'XXXXXXXX');
      }
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { var p = document.getElementById('ubm-tools-panel'); if (p) p.remove(); }
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();

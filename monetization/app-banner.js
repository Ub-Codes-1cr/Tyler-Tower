/* Drop-in Pro entitlement UI for Tyler-Tower. Non-blocking, a11y-friendly, no external deps. */
(function () {
  if (window.__UBM_BANNER__) return;
  window.__UBM_BANNER__ = true;
  var cfg = window.__UBM_CONFIG__ || {};
  var KEY = 'ubm-entitlement-v2';
  var PREFIX = (cfg.license && cfg.license.prefix) || 'UBPR-';
  var CHECKOUT = (cfg.checkout && cfg.checkout.pro_monthly) || './pricing.html';
  var SUPPORT = cfg.support_email || 'ubada.devops@gmail.com';

  function read() {
    try { return JSON.parse(localStorage.getItem(KEY) || '{}') || {}; }
    catch (e) { return {}; }
  }
  function write(s) { try { localStorage.setItem(KEY, JSON.stringify(s)); } catch (e) {} }
  function plan(s) {
    if (s.plan === 'pro' || s.plan === 'team' || s.licensePlan === 'pro' || s.licensePlan === 'team') return s.plan || s.licensePlan;
    var days = (cfg.plans && cfg.plans.pro && cfg.plans.pro.trial_days) || 7;
    if (s.trialStartedAt && (Date.now() - Number(s.trialStartedAt)) / 86400000 < days) return 'pro (trial)';
    return 'free';
  }
  function injectCSS(base) {
    var l = document.createElement('link');
    l.rel = 'stylesheet';
    l.href = base + 'app-banner.css';
    document.head.appendChild(l);
  }
  function showUpsell(current) {
    if (current !== 'free') return;
    var bar = document.createElement('aside');
    bar.className = 'ubm-bar';
    bar.setAttribute('role', 'region');
    bar.setAttribute('aria-label', 'Tyler-Tower Pro upgrade');
    bar.innerHTML = '<span class="ubm-label">PRO</span>' +
      '<span class="ubm-text">Unlock Cloud-synced settings &amp; link backups, Unlimited custom themes and layouts, Priority provider requests with fast-track shipping, Cloud sync and encrypted backups</span>' +
      '<button type="button" class="ubm-btn ubm-primary" data-ubm="trial">Try 7-day Pro</button>' +
      '<button type="button" class="ubm-btn" data-ubm="key">Have a key?</button>' +
      '<button type="button" class="ubm-close" aria-label="Dismiss" data-ubm="dismiss">\u00d7</button>';
    document.body.appendChild(bar);
  }
  function dialog(title, bodyHtml) {
    var old = document.getElementById('ubm-dialog');
    if (old) old.remove();
    var d = document.createElement('div');
    d.id = 'ubm-dialog';
    d.className = 'ubm-modal';
    d.setAttribute('role', 'dialog');
    d.setAttribute('aria-modal', 'true');
    d.setAttribute('aria-label', title);
    d.innerHTML = '<div class="ubm-modal-card"><div class="ubm-modal-head"><strong>' + title + '</strong>' +
      '<button type="button" class="ubm-close" aria-label="Close" data-ubm="close">\u00d7</button></div>' +
      '<div class="ubm-modal-body">' + bodyHtml + '</div></div>';
    document.body.appendChild(d);
    return d;
  }
  function keyDialog(msg) {
    dialog('Activate Tyler-Tower Pro',
      '<p class="ubm-note">' + (msg || 'Paste your license key. Works offline for 7 days after activation.') + '</p>' +
      '<label for="ubm-key">License key</label>' +
      '<input id="ubm-key" class="ubm-input" type="text" placeholder="' + PREFIX + 'XXXXXXXX" autocomplete="off">' +
      '<div class="ubm-actions"><button type="button" class="ubm-btn ubm-primary" data-ubm="activate">Activate</button>' +
      '<a class="ubm-btn" href="' + CHECKOUT + '">Get Pro</a></div>' +
      '<p class="ubm-note">Need help? <a href="mailto:' + SUPPORT + '">' + SUPPORT + '</a></p>');
    var inp = document.getElementById('ubm-key');
    if (inp) inp.focus();
  }
  function offlineNotice() {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      var n = document.createElement('div');
      n.className = 'ubm-offline';
      n.setAttribute('role', 'status');
      n.textContent = 'Offline mode - local features keep working; sync resumes when connected.';
      document.body.appendChild(n);
    }
  }
  document.addEventListener('click', function (e) {
    var t = e.target.closest && e.target.closest('[data-ubm]');
    if (!t) return;
    var a = t.getAttribute('data-ubm');
    var s = read();
    if (a === 'trial') { s.trialStartedAt = Date.now(); write(s); location.reload(); }
    else if (a === 'key') { keyDialog(); }
    else if (a === 'activate') {
      var v = (document.getElementById('ubm-key') || {}).value || '';
      v = v.trim().toUpperCase();
      if (v.indexOf(PREFIX) === 0 && v.length >= PREFIX.length + 8) {
        s.plan = v.slice(-5) === '-TEAM' ? 'team' : 'pro';
        s.licenseKey = v; s.licensePlan = s.plan; s.activatedAt = new Date().toISOString();
        write(s); location.reload();
      } else { keyDialog('Invalid key. Expected ' + PREFIX + ' followed by at least 8 characters.'); }
    }
    else if (a === 'dismiss') { var bar = document.querySelector('.ubm-bar'); if (bar) bar.remove(); }
    else if (a === 'close') { var d = document.getElementById('ubm-dialog'); if (d) d.remove(); }
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') { var d = document.getElementById('ubm-dialog'); if (d) d.remove(); }
  });
  function init() {
    var base = (document.currentScript && document.currentScript.src)
      ? document.currentScript.src.replace(/[^/]+$/, '') : 'monetization/';
    injectCSS(base);
    var s = read();
    showUpsell(plan(s));
    offlineNotice();
    // Respect first successful local interaction by marking engagement (non-intrusive)
    document.addEventListener('submit', function () {
      if (!s.firstActionAt) { s.firstActionAt = new Date().toISOString(); write(s); }
    }, { once: true });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();

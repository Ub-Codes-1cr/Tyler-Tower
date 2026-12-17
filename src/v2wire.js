// Tyler Tower v2 — Live SQLite Campus Wiring (Phase 8)
// Keeps v1 visuals untouched while replacing simulated backend data with live SQLite state
// from /api/v2/* when served over HTTP (and stays safe no-op in standalone file:// demo mode).
import { DEPTS, LAYOUT } from './data.js';

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function fmtDurationSince(iso) {
  if (!iso) return '0m';
  const ms = Math.max(0, Date.now() - Date.parse(iso));
  const mins = Math.floor(ms / 60000);
  if (mins < 1) return '<1m';
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

export function initV2Wire({ R, tasks, openAgentRail, packetEngine, dottedSystem, ultronBrain } = {}) {
  if (typeof window === 'undefined' || !location.protocol.startsWith('http')) {
    return { live: false };
  }

  let state = null;
  let lastSeenLogId = 0;
  let lastConnSig = '';

  // 1. Mount HUD live progress bar ("Tasks done: Y of 500 · Day X of 30")
  const hud = document.getElementById('hud') || document.body;
  let progEl = document.getElementById('v2ProgressPill');
  if (!progEl) {
    progEl = document.createElement('div');
    progEl.id = 'v2ProgressPill';
    progEl.innerHTML = `
      <div class="v2p-top">
        <span class="v2p-label" id="v2ProgLabel">Tasks done: 0 of 500</span>
        <span class="v2p-day" id="v2DayLabel">Day 6 of 30</span>
      </div>
      <div class="v2p-track"><i id="v2ProgBar" style="width:0%"></i></div>
    `;
    hud.appendChild(progEl);
  }

  function renderProgress() {
    if (!state) return;
    const done = state.stats?.doneCount ?? 0;
    const target = state.stats?.challengeTarget ?? 500;
    const pct = Math.min(100, Math.round((done / Math.max(1, target)) * 1000) / 10);
    const lbl = document.getElementById('v2ProgLabel');
    const day = document.getElementById('v2DayLabel');
    const bar = document.getElementById('v2ProgBar');
    if (lbl) lbl.textContent = `Tasks done: ${done} of ${target}`;
    if (day) day.textContent = `Day ${state.dayOfChallenge || 1} of ${state.challengeDays || 30}`;
    if (bar) bar.style.width = `${pct}%`;
  }

  // 2. Real Approvals Engine (#approvalsOv)
  function renderApprovals() {
    if (!state) return;
    const queue = document.getElementById('apprQueue');
    const badge = document.getElementById('apprBadgeCount');
    if (!queue) return;

    const list = state.approvals || [];
    const pending = list.filter((a) => a.state === 'pending');
    if (badge) badge.textContent = `${pending.length} PENDING`;

    if (!list.length) {
      queue.innerHTML = `
        <div class="ov-card">
          <div class="ov-card-head">
            <span class="ov-card-title">Safety Gates Clear</span>
            <span class="ov-badge" style="background:rgba(16,185,129,0.15);color:#10B981;">0 PENDING</span>
          </div>
          <div class="ov-card-desc">Active safety gates: <code>${esc((state.safetyGates || []).join(', '))}</code>. Any task spending money or permanently deleting files pauses here for your approval.</div>
        </div>
      `;
      return;
    }

    queue.innerHTML = list.map((a) => {
      const isPending = a.state === 'pending';
      const badgeCol = isPending ? '#EF4444' : a.state === 'approved' ? '#10B981' : '#6B7280';
      return `
        <div class="ov-card" data-appr-id="${esc(a.id)}">
          <div class="ov-card-head">
            <span class="ov-card-title">${esc(a.gate_type.toUpperCase())} · ${esc(a.task_title || a.task_id)}</span>
            <span class="ov-badge" style="color:${badgeCol};border-color:${badgeCol}55;">${esc(a.state.toUpperCase())}</span>
          </div>
          <div class="ov-card-desc">
            <strong>Agent:</strong> <code>${esc(a.assigned_agent || 'daemon')}</code> (${esc(a.division || 'ops')})<br>
            ${esc(a.payload_summary)}
          </div>
          <div class="ov-card-tags">
            <span class="ov-tag">Gate: ${esc(a.gate_type)}</span>
            <span class="ov-tag">Created: ${esc((a.created_at || '').slice(0, 16).replace('T', ' '))}</span>
          </div>
          ${isPending ? `
            <div class="ov-card-actions">
              <button class="ov-btn-sm primary" data-decide="approved" data-id="${esc(a.id)}">Approve</button>
              <button class="ov-btn-sm danger" data-decide="denied" data-id="${esc(a.id)}">Deny</button>
            </div>
          ` : `<div class="ov-card-tags"><span class="ov-tag">Decided: ${esc(a.decided_at || '')}</span></div>`}
        </div>
      `;
    }).join('');

    queue.querySelectorAll('button[data-decide]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.id;
        const decision = btn.dataset.decide;
        btn.disabled = true;
        await fetch(`/api/v2/approvals/${encodeURIComponent(id)}/decide`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ decision }),
        });
        await refresh();
      });
    });
  }

  // 3. Real Connectors Vault (#connectorsOv): 10 chats + Glance 360 + Tailscale
  function renderConnectors() {
    if (!state) return;
    const ov = document.getElementById('connectorsOv');
    if (!ov) return;
    const grid = ov.querySelector('.ov-grid');
    const badge = ov.querySelector('.ov-header .ov-badge');
    const chats = state.chats || [];
    const statusOf = (c) => {
      if (c.quota_state === 'rate_limited') return { label: 'RATE-LIMITED', col: '#F59E0B' };
      if (c.health === 'healthy' && c.enabled === 1) return { label: 'HEALTHY', col: '#10B981' };
      if (c.health === 'degraded' || (c.enabled === 0 && c.health === 'healthy')) return { label: 'STANDBY', col: '#F59E0B' };
      if (c.health === 'down') return { label: 'NOT CONNECTED', col: '#EF4444' };
      return { label: 'NOT CONNECTED', col: '#6B7280' };
    };
    const healthyCount = chats.filter((c) => statusOf(c).label === 'HEALTHY').length;
    const standbyCount = chats.filter((c) => statusOf(c).label === 'STANDBY').length;
    const notConnCount = chats.length - healthyCount - standbyCount;
    if (badge) badge.textContent = `${healthyCount} HEALTHY · ${standbyCount} STANDBY · ${notConnCount} NOT CONNECTED (${chats.length} TENANTS)`;

    const chatCards = chats.map((c) => {
      const st = statusOf(c);
      const isPlaceholder = c.id.startsWith('placeholder-') || (c.id === 'instinct' && st.label !== 'HEALTHY');
      const phTag = c.id === 'instinct' && st.label !== 'HEALTHY'
        ? '<span class="ov-tag" style="color:#B45309;background:rgba(245,158,11,0.14);">PLACEHOLDER (needs key)</span>'
        : c.id.startsWith('placeholder-')
          ? '<span class="ov-tag" style="color:#B45309;background:rgba(245,158,11,0.14);">PLACEHOLDER</span>'
          : '';

      return `
        <div class="ov-card" data-tenant-id="${esc(c.id)}">
          <div class="ov-card-head">
            <span class="ov-card-title"><span class="ov-dot-live" style="background:${st.col}"></span> #${c.onboarding_order} ${esc(c.service)}</span>
            <span class="ov-badge" style="color:${st.col};border-color:${st.col}55;">${esc(st.label)}</span>
          </div>
          <div class="ov-card-desc">Plugin: <code>v2/adapters/plugins/${esc(c.adapter_plugin)}.mjs</code> · Auth: <code>${esc(c.auth_reference || 'local')}</code></div>
          <div class="ov-card-tags">
            ${phTag}
            <span class="ov-tag">Today: ${c.daily_usage || 0} runs</span>
            <span class="ov-tag">Tokens: ${c.daily_tokens || 0}</span>
            <span class="ov-tag">Quota: ${esc(c.quota_state)}</span>
          </div>
        </div>
      `;
    }).join('');

    const gRows = state.glance?.rows || [];
    const gFeed = state.glance?.feed || [];
    const latestGlance = gRows[0];
    const gConf = Boolean(state.glance?.configured);
    const gDry = state.glance?.dryRunPayload || {};
    const feedHtml = gFeed.length
      ? gFeed.slice(0, 6).map((f) => {
          let d = {};
          try { d = JSON.parse(f.detail || '{}'); } catch {}
          return `<div style="font-size:11px;padding:4px 0;border-top:1px solid var(--hairline);">
            <b>${esc(f.event)}</b> · ${esc(d.title || f.entity_id)}
            <span style="color:var(--grey);">(${esc(d.division || '')} · ${esc((f.ts || '').slice(11, 19))})</span>
          </div>`;
        }).join('')
      : '<div style="font-size:11px;color:var(--grey);margin-top:6px;">No Glance feed events yet. Complete a task to emit one.</div>';
    const glanceCard = `
      <div class="ov-card" style="grid-column: span 2;">
        <div class="ov-card-head">
          <span class="ov-card-title"><span class="ov-dot-live" style="background:${gConf ? '#10B981' : '#F59E0B'}"></span> Glance 360 Digest & Live Feed</span>
          <span class="ov-badge">${gConf ? 'CONFIGURED' : 'NOT VERIFIED (DRY-RUN)'} · ${esc(state.glance?.label || '1 day behind by design')}</span>
        </div>
        <div class="ov-card-desc">
          Nightly 12:00 AM IST push + missed-day catch-up queue.
          ${latestGlance ? `Latest SQLite row (<b>${esc(latestGlance.stat_date)}</b>): <b>${latestGlance.tasks_completed}</b> done, ${latestGlance.hours_worked}h, pushed=${latestGlance.pushed_to_glance ? 'yes' : 'queued'}.` : 'Waiting for first completed task.'}
        </div>
        <div style="margin-top:8px;">
          <div style="font-size:10.5px;font-weight:700;letter-spacing:.06em;color:var(--grey);margin-bottom:4px;">LIVE GLANCE FEED (${gFeed.length})</div>
          ${feedHtml}
        </div>
        <details style="margin-top:8px;font-size:11px;">
          <summary style="cursor:pointer;font-weight:600;">12:00 AM Job Payload Preview (Dry Run)</summary>
          <pre style="margin:6px 0 0;padding:8px;background:rgba(0,0,0,0.05);border-radius:6px;overflow:auto;font-size:10.5px;">${esc(JSON.stringify(gDry, null, 2))}</pre>
        </details>
      </div>
    `;

    const ts = state.tailscale || {};
    const tsCard = `
      <div class="ov-card">
        <div class="ov-card-head">
          <span class="ov-card-title"><span class="ov-dot-live"></span> Tailscale Single-Source Access</span>
          <span class="ov-badge">${ts.running ? 'ONLINE' : ts.installed ? 'STOPPED' : 'NOT INSTALLED'}</span>
        </div>
        <div class="ov-card-desc">${ts.urls?.length ? `Open from PC/phone: <code>${esc(ts.urls.join(' · '))}</code>` : 'Install Tailscale on Legion to access from PC & phone.'}</div>
      </div>
    `;

    const connSig = JSON.stringify({ chats: state.chats, glance: state.glance, tailscale: state.tailscale });
    if (connSig === lastConnSig) return;
    lastConnSig = connSig;
    if (grid) grid.innerHTML = chatCards + glanceCard + tsCard;
  }

  // 4. Desk-click / agent rail real data + 25 active vs 10 benched indicators
  function renderAgentPanel(agentId) {
    if (!state || !agentId) return;
    const agent = (state.roster?.agents || []).find((a) => a.id === agentId);
    if (!agent) return;
    const isActive = agent.is_active === 1;
    const curTask = (state.queue || []).find((t) => t.id === agent.current_task_id)
      || (state.queue || []).find((t) => t.assigned_agent === agentId && t.state === 'in_progress')
      || (state.queue || []).find((t) => t.assigned_agent === agentId && t.state === 'queued');

    const roleEl = document.querySelector('#railAgent .mh-role');
    if (roleEl && !roleEl.dataset.v2Tagged) {
      roleEl.textContent = `${roleEl.textContent} · ${isActive ? 'ACTIVE (25)' : 'BENCHED'}`;
      roleEl.dataset.v2Tagged = '1';
    }

    const mNow = document.getElementById('mNow');
    if (mNow) {
      if (curTask) {
        let meta = {};
        try { meta = JSON.parse(curTask.metadata || '{}'); } catch {}
        const chain = meta.main_title
          ? `#${meta.main_rank} ${meta.main_title} › ${meta.subtask_name}`
          : curTask.source_list;
        const elapsed = curTask.started_at ? fmtDurationSince(curTask.started_at) : `est ${curTask.estimated_minutes}m`;
        mNow.innerHTML = `
          <div><b>${curTask.state === 'in_progress' ? 'WORKING NOW' : 'NEXT IN QUEUE'}</b> · ${esc(curTask.title)}</div>
          <div style="font-size:11px;color:var(--grey);margin-top:4px;">From: ${esc(chain)} · Elapsed: ${esc(elapsed)}</div>
        `;
      } else {
        mNow.innerHTML = `<div><b>${isActive ? 'IDLE (READY)' : 'BENCHED'}</b> · No task assigned right now</div>`;
      }
    }
  }

  // 5. Real settings panel: editable 25-agent roster + safety gates
  function renderSettingsRoster() {
    if (!state) return;
    const settOv = document.getElementById('settingsOv');
    if (!settOv) return;
    const container = settOv.querySelector('div[style*="max-width"]');
    if (!container) return;

    let box = document.getElementById('v2RosterSettingsBox');
    if (!box) {
      box = document.createElement('div');
      box.id = 'v2RosterSettingsBox';
      box.className = 'ov-setting-row';
      box.style.flexDirection = 'column';
      box.style.alignItems = 'stretch';
      box.style.gap = '10px';
      container.appendChild(box);
    }

    const agents = state.roster?.agents || [];
    const activeIds = new Set(state.roster?.activeIds || []);
    box.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;">
        <div>
          <div class="ov-setting-label">Active Agent Roster (${activeIds.size} of ${agents.length} seats active)</div>
          <div class="ov-setting-sub">Safety gates: <code>${esc((state.safetyGates || []).join(', '))}</code></div>
        </div>
        <button class="ov-btn-sm primary" id="v2SaveRosterBtn">Save Roster</button>
      </div>
      <div id="v2RosterGrid" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(175px,1fr));gap:6px;max-height:220px;overflow:auto;">
        ${agents.map((a) => `
          <label style="display:flex;align-items:center;gap:6px;font-size:11.5px;cursor:pointer;">
            <input type="checkbox" class="v2-roster-chk" value="${esc(a.id)}" ${activeIds.has(a.id) ? 'checked' : ''}>
            <span><b>${esc(a.name)}</b> <small style="color:var(--grey)">(${esc(a.division)})</small></span>
          </label>
        `).join('')}
      </div>
    `;

    const saveBtn = document.getElementById('v2SaveRosterBtn');
    if (saveBtn) {
      saveBtn.addEventListener('click', async () => {
        const checked = [...box.querySelectorAll('.v2-roster-chk:checked')].map((el) => el.value);
        saveBtn.disabled = true;
        await fetch('/api/v2/roster', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ activeIds: checked }),
        });
        await refresh();
      });
    }
  }

  // 6. Real Conduit Packets fired from SQLite state_logs (no fake timer needed)
  function emitPacketsFromLogs() {
    if (!state?.recentLogs || !window.TYLER_NETWORK) return;
    const logs = [...state.recentLogs].reverse();
    for (const log of logs) {
      if (log.id <= lastSeenLogId) continue;
      lastSeenLogId = Math.max(lastSeenLogId, log.id);

      let detail = {};
      try { detail = JSON.parse(log.detail || '{}'); } catch {}
      const div = detail.division || 'ops';
      const layout = LAYOUT[div];
      if (!layout) continue;
      const deskVec = { x: layout.pos[0], y: 0.28, z: layout.pos[1], clone() { return { ...this }; } };

      if (log.event === 'task_dispatched' || log.event === 'whatsapp_prompt_sent') {
        try { window.TYLER_NETWORK.streamTaskToDesk(div, deskVec); } catch {}
      } else if (log.event === 'task_completed') {
        try { window.TYLER_NETWORK.returnResultFromDesk(div, deskVec); } catch {}
      }
    }
  }

  // Hook into openAgentRail clicks so desk panels always display live SQLite task/handoff info
  document.addEventListener('click', () => {
    setTimeout(() => {
      const nameEl = document.querySelector('#railAgent .mh-name');
      if (!nameEl || !state?.roster?.agents) return;
      const txt = nameEl.textContent.replace('★', '').trim();
      const hit = state.roster.agents.find((a) => a.name === txt);
      if (hit) renderAgentPanel(hit.id);
    }, 60);
  });

  // 7. Phase 8A Action Logs (#logsOv)
  function renderLogs() {
    if (!state) return;
    const listEl = document.getElementById('logsList');
    const badgeEl = document.getElementById('logsBadge');
    const subEl = document.getElementById('logsSub');
    if (!listEl) return;
    const rows = state.actionLogs || [];
    if (badgeEl) badgeEl.textContent = `${rows.length} ROWS`;
    if (subEl && state.allowedWorkDir) subEl.textContent = `Allowed folder: ${state.allowedWorkDir} · Every [R], [W], [X] tool call is logged to SQLite.`;
    if (!rows.length) {
      listEl.innerHTML = `<div class="ov-card"><div class="ov-card-desc">No action log entries yet.</div></div>`;
      return;
    }
    listEl.innerHTML = rows.map((r) => {
      const col = r.status === 'ok' ? '#10B981' : r.status === 'refused' ? '#EF4444' : '#F59E0B';
      return `
        <div class="ov-card">
          <div class="ov-card-head">
            <span class="ov-card-title">[${esc(r.approval_level)}] ${esc(r.tool)} · <code>${esc(r.input_summary)}</code></span>
            <span class="ov-badge" style="color:${col};border-color:${col}55;">${esc(r.status.toUpperCase())}</span>
          </div>
          <div class="ov-card-desc">${esc(r.result)} · <small style="color:var(--grey)">${esc((r.ts || '').slice(0, 19).replace('T', ' '))}</small></div>
        </div>
      `;
    }).join('');
  }

  // 9. Phase 8F schedule strip (#schedList): active reminders + page watches
  function renderSchedules() {
    const el = document.getElementById('schedList');
    if (!el || !state) return;
    const reminders = state.reminders || [];
    const watches = (state.watches || []).filter((w) => w.status === 'active');
    const chips = [];
    for (const r of reminders) {
      let when = r.due_at;
      try { when = new Date(r.due_at).toLocaleString(); } catch {}
      chips.push(`<span class="ov-tag">REMIND · ${esc(r.title)} · ${esc(when)}${r.repeat !== 'once' ? ` · ${esc(r.repeat)}` : ''}</span>`);
    }
    for (const w of watches) {
      chips.push(`<span class="ov-tag">WATCH · ${esc(w.label || w.url)}</span>`);
    }
    el.innerHTML = chips.length
      ? `<span class="ov-badge" style="background:rgba(255,255,255,0.06);color:var(--ink);">${reminders.length} REMINDERS · ${watches.length} WATCHES</span>${chips.join('')}`
      : `<span style="color:var(--grey);">No active reminders or watches.</span>`;
  }

  async function runToolTest(payload) {
    const out = document.getElementById('logsTestOut');
    const res = await fetch('/api/v2/tools/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const j = await res.json().catch(() => ({}));
    if (out) out.textContent = `HTTP ${res.status}: ${j.error || j.log?.result || 'OK'}`;
    await refresh();
  }
  document.getElementById('btnTestReadOk')?.addEventListener('click', () => runToolTest({ tool: 'fs.read', level: 'R', input: { path: 'welcome.txt' } }));
  document.getElementById('btnTestReadOut')?.addEventListener('click', () => runToolTest({ tool: 'fs.read', level: 'R', input: { path: '..\\package.json' } }));
  document.getElementById('btnTestWriteAppr')?.addEventListener('click', () => runToolTest({ tool: 'fs.write', level: 'W', input: { path: 'phase8a-test.txt', content: 'hello' } }));

  // 8. Phase 8B file-tool runner (#toolPick / #btnRunTool)
  async function runToolFromForm() {
    const out = document.getElementById('toolRunOut');
    const tool = document.getElementById('toolPick')?.value || 'fs.list';
    const input = {};
    const pathVal = document.getElementById('toolPath')?.value.trim();
    const toVal = document.getElementById('toolTo')?.value.trim();
    const contentVal = document.getElementById('toolContent')?.value;
    const commandVal = document.getElementById('toolCommand')?.value.trim();
    const urlVal = document.getElementById('toolUrl')?.value.trim();
    const titleVal = document.getElementById('toolTitle')?.value.trim();
    const atVal = document.getElementById('toolAt')?.value.trim();
    const idVal = document.getElementById('toolId')?.value.trim();
    if (pathVal) input.path = pathVal;
    if (toVal) input.to = toVal;
    if (contentVal) input.content = contentVal;
    if (commandVal) input.command = commandVal;
    if (urlVal) input.url = urlVal;
    if (titleVal) { input.title = titleVal; input.label = titleVal; }
    if (tool.startsWith('draft.')) {
      if (titleVal) input.topic = titleVal;
      if (contentVal) input.notes = contentVal;
    }
    const endVal = document.getElementById('toolEnd')?.value.trim();
    if (endVal) input.end = endVal;
    if (tool.startsWith('cal.')) {
      if (tool === 'cal.free') {
        if (atVal) input.day = atVal;
      } else if (atVal) {
        input.start = atVal;
      }
      if (tool === 'cal.add' && contentVal) input.description = contentVal;
    }
    if (tool.startsWith('mail.')) {
      if (titleVal) input.subject = titleVal;
      if (contentVal) input.body = contentVal;
    }
    if (tool.startsWith('errand.')) {
      const kindVal = document.getElementById('toolKind')?.value.trim();
      const priceVal = document.getElementById('toolPrice')?.value.trim();
      const curVal = document.getElementById('toolCurrency')?.value.trim();
      if (kindVal) input.kind = kindVal;
      if (priceVal !== '') input.price = Number(priceVal);
      if (curVal) input.currency = curVal;
      if (tool === 'errand.add' && titleVal) input.title = titleVal;
      if (tool === 'errand.add' && contentVal) input.note = contentVal;
      if (tool === 'errand.order' && idVal) input.ids = idVal.split(',').map((s) => s.trim()).filter(Boolean);
      if (tool === 'errand.night') { delete input.kind; delete input.price; delete input.currency; delete input.title; }
    }
    if (atVal) input.at = atVal;
    if (idVal) input.id = idVal;
    const res = await fetch('/api/v2/tools/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tool, input }),
    });
    const j = await res.json().catch(() => ({}));
    if (out) {
      out.textContent = res.status === 202
        ? `HTTP 202: queued in Approvals (${j.approvalId || 'pending'})`
        : `HTTP ${res.status}: ${j.error || j.log?.result || j.result || 'OK'}`;
    }
    await refresh();
  }
  document.getElementById('btnRunTool')?.addEventListener('click', runToolFromForm);

  async function refresh() {
    try {
      const res = await fetch('/api/v2/state', { cache: 'no-store' });
      if (!res.ok) return;
      state = await res.json();
      window.TYLER_V2 = state;
      renderProgress();
      renderApprovals();
      renderConnectors();
      renderSettingsRoster();
      renderLogs();
      renderSchedules();
      emitPacketsFromLogs();
    } catch {}
  }

  refresh();
  setInterval(refresh, 4000);
  window.TYLER_V2_REFRESH = refresh;

  return {
    live: true,
    refresh,
    getState: () => state,
    renderAgentPanel,
  };
}

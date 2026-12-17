// Tyler Tower v2 — Live SQLite Task Layer (Phase 1)
// Replaces the v1 in-memory simulation with real SQLite data from /api/v2/tasks
// and /api/v2/tasks/:id/state, including main > subtask > micro-task hierarchy.
import { DEPTS, AGENTS, DEPT_KEYS } from './data.js';
import { parseWhen, describe, fromPicker, untilText } from './when.js';
import { initCalendar } from './calendar.js';
import { MODEL_KEYS, MODELS, DEFAULT_MODEL, modelName, normModel, EFFORT_KEYS, EFFORT_NAME, normEffort } from './models.js';

const STATE_LABEL = { next: 'Backlog', doing: 'In progress', waiting: 'Waiting', done: 'Done', sched: 'Scheduled', scheduled: 'Scheduled' };
const RT_DEPTS = ['emails', 'fin', 'sales'];
const RT_NAMES = { emails: 'Emails', fin: 'Finance', sales: 'Sales' };

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function span(ms) {
  const m = Math.max(0, Math.floor(ms / 60000));
  if (m < 1) return 'just now';
  if (m < 60) return m + 'm';
  const h = Math.floor(m / 60);
  if (h < 24) return h + 'h';
  return Math.floor(h / 24) + 'd';
}

function parseMeta(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return {}; }
}

function mapSqlState(row) {
  if (row.state === 'done') return 'done';
  if (row.state === 'in_progress') return 'doing';
  if (row.state === 'waiting_approval') return 'waiting';
  if (row.state === 'queued' && row.scheduled_for && Date.parse(row.scheduled_for) > Date.now()) return 'scheduled';
  return 'next';
}

export function initTasks({ R, getFocused, enterFocus, zoomToApproval, openAgent, feedPush, spawnEmote, brain, onLive }) {
  const byId = Object.fromEntries(AGENTS.map((a) => [a.id, a]));
  const agentOf = (id) => byId[id] || AGENTS[0];
  const deptLead = (k) => AGENTS.find((a) => a.dept === k && a.lead) || AGENTS.find((a) => a.dept === k) || AGENTS[0];

  const API = location.protocol.startsWith('http') ? '/api' : '';
  let live = Boolean(API);
  let tasks = [];
  let v2Stats = null;
  let dbDivisions = [];
  let dbSkills = [];
  let modelCatalog = [];
  let filterDiv = '';
  let filterSkill = '';
  let atPage = 0;
  let atSearch = '';
  let atDiv = '';
  let atSkill = '';
  let atStatus = '';
  let itchItems = [];
  let itchCounts = { all: 0, open: 0, done: 0, empty_slot: 0 };
  let itchFilter = 'all';
  let routines = [];
  let filter = 'all';
  let dept = 'marketing';
  let modalTaskId = null;

  const expandedMains = new Set();
  const expandedSubs = new Set();

  // Keep DOM refs for Task Panel & Big Editor
  const panel = document.getElementById('tpanel');
  const P_ = {
    dd: panel.querySelector('.tp-dd'),
    ddName: panel.querySelector('.tp-dd .tp-ddn'),
    ddDot: panel.querySelector('.tp-dd .dot'),
    menu: panel.querySelector('.tp-menu'),
    input: panel.querySelector('.tp-in'),
    add: panel.querySelector('.tp-add'),
    hint: panel.querySelector('.tp-hint'),
    chips: panel.querySelector('.tp-chips'),
    rows: panel.querySelector('.tp-rows'),
    scope: panel.querySelector('.tp-scope'),
    rep: panel.querySelector('.tp-rep'),
    repRow: panel.querySelector('.tp-rep-row'),
    cad: panel.querySelector('.tp-cad'),
    at: panel.querySelector('.tp-at'),
    okc: panel.querySelector('.tp-okc'),
    next: panel.querySelector('.tp-next'),
    model: panel.querySelector('.tp-model'),
    effort: panel.querySelector('.tp-effort'),
    bigBtn: panel.querySelector('.tp-big-btn'),
    team: panel.querySelector('.tp-team'),
  };

  const big = document.getElementById('tpBig');
  const B_ = {
    in: big.querySelector('.tb-in'),
    dept: big.querySelector('.tb-dept'),
    dot: big.querySelector('.tb-head .dot'),
    hint: big.querySelector('.tb-hint'),
    add: big.querySelector('.tb-add'),
    close: big.querySelector('.tb-close'),
  };

  // Detail modal refs
  const modal = document.getElementById('taskDetailModal');
  const M_ = {
    title: document.getElementById('tdmTitle'),
    meta: document.getElementById('tdmMeta'),
    actions: document.getElementById('tdmActions'),
    children: document.getElementById('tdmChildren'),
    close: document.getElementById('tdmClose'),
  };

  function closeModal() {
    modalTaskId = null;
    if (modal) modal.classList.remove('on');
  }
  if (M_.close) M_.close.addEventListener('click', closeModal);
  if (modal) modal.addEventListener('click', (e) => { if (e.target === modal) closeModal(); });

  let officeModel = DEFAULT_MODEL, modelTouched = false;
  function populateModelPicker(catalog) {
    const prev = P_.model.value || officeModel;
    if (Array.isArray(catalog) && catalog.length > 0) {
      P_.model.innerHTML = catalog.map((grp) =>
        `<optgroup label="${esc(grp.provider)}">${(grp.models || []).map((m) => `<option value="${esc(m.id)}">${esc(m.label)}</option>`).join('')}</optgroup>`
      ).join('');
    } else {
      P_.model.innerHTML = MODEL_KEYS.map((k) => `<option value="${k}">${MODELS[k].name.toUpperCase()}</option>`).join('');
    }
    const hasPrev = [...P_.model.options].some((o) => o.value === prev);
    P_.model.value = hasPrev ? prev : (P_.model.options[0]?.value || officeModel);
  }
  populateModelPicker([]);
  P_.model.addEventListener('change', () => { modelTouched = P_.model.value !== officeModel; P_.model.classList.toggle('set', modelTouched); });
  P_.model.addEventListener('keydown', (e) => e.stopPropagation());
  function setOfficeModel(k) { officeModel = normModel(k) || DEFAULT_MODEL; if (!modelTouched && [...P_.model.options].some((o) => o.value === officeModel)) P_.model.value = officeModel; }
  const chosenModel = () => (modelTouched ? P_.model.value : null);

  let officeEffort = '', effortTouched = false;
  P_.effort.innerHTML = `<option value="">AUTO</option>` + EFFORT_KEYS.map((k) => `<option value="${k}">${EFFORT_NAME[k].toUpperCase()}</option>`).join('');
  P_.effort.value = officeEffort;
  P_.effort.addEventListener('change', () => { effortTouched = P_.effort.value !== officeEffort; P_.effort.classList.toggle('set', effortTouched); });
  P_.effort.addEventListener('keydown', (e) => e.stopPropagation());
  function setOfficeEffort(k) { officeEffort = normEffort(k) || ''; if (!effortTouched) P_.effort.value = officeEffort; }
  const chosenEffort = () => (effortTouched ? (P_.effort.value || 'auto') : null);
  const effortSend = () => { const e = chosenEffort(); return e && e !== 'auto' ? e : undefined; };

  let repeat = false, teamOn = false, teamsCfg = { enabled: true, max: 4 };
  P_.cad.innerHTML = [['weekdays', 'Every weekday'], ['daily', 'Every day'], ['mon', 'Mondays'], ['tue', 'Tuesdays'], ['wed', 'Wednesdays'], ['thu', 'Thursdays'], ['fri', 'Fridays'], ['sat', 'Saturdays'], ['sun', 'Sundays'], ['hourly', 'Every hour, 9–5, weekdays']].map(([v, l]) => `<option value="${v}">${l}</option>`).join('');
  P_.rep.addEventListener('click', () => { repeat = !repeat; P_.rep.classList.toggle('on', repeat); P_.repRow.hidden = !repeat; });
  P_.team.addEventListener('click', () => { teamOn = !teamOn; P_.team.classList.toggle('on', teamOn); });
  [P_.cad, P_.at, P_.okc].forEach((el) => el.addEventListener('keydown', (e) => e.stopPropagation()));

  function grow() { P_.input.style.height = '30px'; P_.input.style.height = Math.min(118, Math.max(30, P_.input.scrollHeight)) + 'px'; }
  function openBig() { B_.in.value = P_.input.value; B_.in.placeholder = P_.input.placeholder; big.classList.add('on'); B_.in.focus(); }
  function closeBig() { if (!big.classList.contains('on')) return; big.classList.remove('on'); grow(); }

  P_.menu.innerHTML = DEPT_KEYS.map((k) => `<button data-k="${k}"><span class="dot" style="background:${DEPTS[k].chip}"></span>${DEPTS[k].name}</button>`).join('');
  P_.menu.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => { setDept(b.dataset.k); P_.menu.classList.remove('on'); P_.input.focus(); }));
  P_.dd.addEventListener('click', (e) => { e.stopPropagation(); P_.menu.classList.toggle('on'); });
  document.addEventListener('click', () => P_.menu.classList.remove('on'));

  function setDept(k) {
    if (!DEPTS[k]) return;
    dept = k;
    P_.ddName.textContent = DEPTS[k].short;
    P_.ddDot.style.background = DEPTS[k].chip;
    B_.dept.textContent = DEPTS[k].name.toUpperCase();
    B_.dot.style.background = DEPTS[k].chip;
    P_.input.placeholder = `Type a task for ${DEPTS[k].name.toLowerCase()}…`;
  }
  setDept('marketing');

  function say(html, cls = '') {
    P_.hint.innerHTML = html;
    P_.hint.className = 'tp-hint on' + (cls ? ' ' + cls : '');
    B_.hint.innerHTML = html;
    B_.hint.className = 'tp-hint tb-hint on' + (cls ? ' ' + cls : '');
  }

  // Normalize SQLite task rows into UI task objects + parent/child links
  function normalizeTasks(rows) {
    const map = new Map();
    const childrenMap = new Map();

    for (const r of rows) {
      const meta = parseMeta(r.metadata);
      const d = DEPTS[r.division] ? r.division : 'ops';
      const ag = (r.assigned_agent && byId[r.assigned_agent]) ? r.assigned_agent : deptLead(d).id;
      const lvl = meta.level || (r.state === 'split' ? (r.chunk_parent ? 'subtask' : 'main') : (r.chunk_parent ? 'micro' : 'task'));
      const divSkill = (dbSkills.find((s) => (s.divisions || []).includes(d)) || {}).id || 'local-automation';
      const skill = meta.skill || (r.task_type && r.task_type !== 'general' ? r.task_type : divSkill);
      const item = {
        id: r.id,
        sid: r.id,
        title: r.title,
        description: r.description || '',
        dept: d,
        skill,
        agent: ag,
        sqlState: r.state,
        state: mapSqlState(r),
        chunkParent: r.chunk_parent || null,
        level: lvl,
        meta,
        priority: r.priority ?? 50,
        estimatedMinutes: r.estimated_minutes ?? 30,
        addedAt: r.created_at ? Date.parse(r.created_at) : Date.now(),
        changedAt: r.finished_at ? Date.parse(r.finished_at) : r.started_at ? Date.parse(r.started_at) : (r.created_at ? Date.parse(r.created_at) : Date.now()),
        doneAt: r.finished_at ? Date.parse(r.finished_at) : 0,
        dueAt: r.scheduled_for ? Date.parse(r.scheduled_for) : 0,
        progress: r.state === 'done' ? 1 : r.state === 'in_progress' ? 0.5 : 0,
        children: [],
      };
      map.set(item.id, item);
      if (item.chunkParent) {
        if (!childrenMap.has(item.chunkParent)) childrenMap.set(item.chunkParent, []);
        childrenMap.get(item.chunkParent).push(item);
      }
    }

    for (const item of map.values()) {
      item.children = childrenMap.get(item.id) || [];
    }

    // Derive effective status for split parents from children if not explicitly done
    for (const item of map.values()) {
      if (item.children.length > 0 && item.sqlState !== 'done') {
        const allDone = item.children.every((c) => c.state === 'done' || c.sqlState === 'done');
        if (allDone) item.state = 'done';
        else if (item.children.some((c) => c.state === 'waiting')) item.state = 'waiting';
        else if (item.children.some((c) => c.state === 'doing')) item.state = 'doing';
        else item.state = 'next';
      }
    }

    return { list: [...map.values()], byIdMap: map };
  }

  let taskById = new Map();
  let lastTasksSig = '';

  async function fetchV2Tasks(force = false) {
    if (!API) return;
    try {
      const res = await fetch('/api/v2/tasks?limit=1000', { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      const rows = data.tasks || [];
      if (Array.isArray(data.divisions)) dbDivisions = data.divisions;
      if (Array.isArray(data.skills)) {
        dbSkills = data.skills.map((s) => {
          let divs = [];
          try { divs = JSON.parse(s.division_mapping || '[]'); } catch {}
          return { ...s, divisions: divs };
        });
      }
      if (Array.isArray(data.modelCatalog) && data.modelCatalog.length > 0 && modelCatalog.length === 0) {
        modelCatalog = data.modelCatalog;
        populateModelPicker(modelCatalog);
      }
      const sig = `${data.stats?.doneCount ?? ''}|${dbDivisions.length}|${dbSkills.length}|` + rows.map((r) => `${r.id}:${r.state}:${r.scheduled_for || ''}`).join(',');
      if (!force && sig === lastTasksSig) return;
      lastTasksSig = sig;
      v2Stats = data.stats || null;
      const norm = normalizeTasks(rows);
      tasks = norm.list;
      taskById = norm.byIdMap;
      populateFilterSelects();
      syncBadges();
      render(true);
      renderBoard();
      renderAllTasksPage();
      if (modalTaskId) renderModal(modalTaskId);
    } catch (e) {
      console.warn('v2 tasks fetch failed:', e.message);
    }
  }

  async function fetchItch() {
    if (!API) return;
    try {
      const res = await fetch('/api/v2/itch', { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      itchItems = data.items || [];
      itchCounts = data.counts || { all: itchItems.length, open: 0, done: 0, empty_slot: 0 };
      if (filter === 'itch') render(true);
      else P_.chips.innerHTML = chipsHTML();
    } catch {}
  }

  async function itchAction(payload) {
    const res = await fetch('/api/v2/itch', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (res.ok) await fetchItch();
  }

  async function toggleComplete(taskId, btnEl) {
    const t = taskById.get(taskId);
    if (!t) return;
    const isDone = t.sqlState === 'done' || t.state === 'done';
    const nextState = isDone ? 'queued' : 'done';
    if (btnEl) btnEl.disabled = true;
    try {
      const res = await fetch(`/api/v2/tasks/${encodeURIComponent(taskId)}/state`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ state: nextState, actor: 'ui' }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || res.statusText);
      }
      if (nextState === 'done' && R[t.agent] && spawnEmote) {
        spawnEmote(R[t.agent], '✓');
        if (feedPush) feedPush(R[t.agent], '✓', `Done: ${t.title}`);
      }
      await fetchV2Tasks();
      if (typeof window.TYLER_V2_REFRESH === 'function') {
        await window.TYLER_V2_REFRESH();
      }
    } catch (e) {
      say(`Could not update task: ${esc(e.message)}`, 'err');
    } finally {
      if (btnEl) btnEl.disabled = false;
    }
  }

  // Sync pod 3D badges from real SQLite leaf tasks
  const leafTasks = () => tasks.filter((t) => t.children.length === 0);

  function syncBadges() {
    const leaves = leafTasks();
    for (const k of DEPT_KEYS) {
      const dl = leaves.filter((t) => t.dept === k);
      const vals = {
        doing: dl.filter((t) => t.state === 'doing').length,
        next: dl.filter((t) => t.state === 'next').length,
        done: dl.filter((t) => t.state === 'done').length,
      };
      for (const st of ['doing', 'next', 'done']) {
        document.querySelectorAll(`[data-tk="${k}-${st}"]`).forEach((b) => {
          const n = String(vals[st]);
          if (b.textContent !== n) b.textContent = n;
        });
      }
    }
  }

  function scopedLeaves() {
    const f = getFocused();
    const leaves = leafTasks();
    return (f && f !== 'brain') ? leaves.filter((t) => t.dept === f) : leaves;
  }

  function scopedAll() {
    const f = getFocused();
    return (f && f !== 'brain') ? tasks.filter((t) => t.dept === f) : tasks;
  }

  const CHIPS = [['all', 'All'], ['sched', 'Scheduled'], ['next', 'Backlog'], ['doing', 'In progress'], ['waiting', 'Waiting'], ['done', 'Done'], ['itch', 'Itch']];

  function countsFor(list) {
    return {
      all: list.length,
      sched: list.filter((t) => t.state === 'scheduled').length,
      next: list.filter((t) => t.state === 'next').length,
      doing: list.filter((t) => t.state === 'doing').length,
      waiting: list.filter((t) => t.state === 'waiting').length,
      done: list.filter((t) => t.state === 'done').length,
    };
  }

  function chipsHTML() {
    const c = countsFor(scopedLeaves());
    c.itch = itchCounts.open ?? itchItems.length;
    return CHIPS.map(([st, lab]) => `<button class="tp-chip${filter === st ? ' on' : ''}${st === 'waiting' ? ' w' : ''}" data-f="${st}">${lab}<b>${c[st]}</b></button>`).join('');
  }
  P_.chips.addEventListener('click', (e) => { const b = e.target.closest('.tp-chip'); if (!b) return; filter = b.dataset.f; render(true); });

  function renderTaskRow(t, { indent = 0, showExpander = false, isExpanded = false, badge = '' } = {}) {
    const isDone = t.state === 'done' || t.sqlState === 'done';
    const a = agentOf(t.agent);
    const chip = `<button class="t-chk${isDone ? ' done' : ''}" data-chk="${esc(t.id)}" title="${isDone ? 'Mark incomplete' : 'Mark complete'}">${isDone ? '✓' : ''}</button>`;
    const exp = showExpander
      ? `<button class="tp-exp" data-exp="${esc(t.id)}" title="${isExpanded ? 'Collapse' : 'Expand'}">${isExpanded ? '▾' : '▸'}</button>`
      : '';
    const lvlBadge = badge ? `<span class="tp-lvl ${badge.cls}">${esc(badge.text)}</span>` : '';
    const chain = (!indent && t.meta?.main_title)
      ? ` · #${t.meta.main_rank || ''} ${esc(t.meta.main_title)}${t.meta.subtask_name ? ' › ' + esc(t.meta.subtask_name) : ''}`
      : '';
    const childDone = t.children.length ? ` · ${t.children.filter((c) => c.state === 'done' || c.sqlState === 'done').length}/${t.children.length} done` : '';
    return `
      <div class="tp-row ${t.state}${isDone ? ' is-done' : ''}" data-id="${esc(t.id)}" data-dept="${esc(t.dept)}" data-agent="${esc(t.agent)}">
        ${exp}${chip}
        <div class="tp-body" data-open-detail="${esc(t.id)}" style="cursor:pointer;">
          <div class="tp-t">${lvlBadge}${esc(t.title)}</div>
          <div class="tp-m">${esc(a.name)} · ${esc(DEPTS[t.dept].short)}${childDone}${chain}</div>
        </div>
        <span class="tp-st ${t.state}">${esc(t.sqlState === 'queued' && t.state === 'next' ? 'queued' : (STATE_LABEL[t.state] || t.state))}</span>
      </div>
    `;
  }

  const tpDivEl = document.getElementById('tpDivFilter');
  const tpSkillEl = document.getElementById('tpSkillFilter');
  const tpClrEl = document.getElementById('tpClearFilters');
  const tpCntEl = document.getElementById('tpFilterCount');

  function populateFilterSelects() {
    if (tpDivEl) {
      const curD = filterDiv;
      tpDivEl.innerHTML = `<option value="">All divisions (${dbDivisions.length})</option>` +
        dbDivisions.map((d) => `<option value="${esc(d)}">${esc((DEPTS[d]?.short || d).toUpperCase())}</option>`).join('');
      tpDivEl.value = dbDivisions.includes(curD) ? curD : '';
    }
    if (tpSkillEl) {
      const curS = filterSkill;
      const availSkills = filterDiv
        ? dbSkills.filter((s) => (s.divisions || []).includes(filterDiv))
        : dbSkills;
      tpSkillEl.innerHTML = `<option value="">All skills (${availSkills.length})</option>` +
        availSkills.map((s) => `<option value="${esc(s.id)}">${esc(s.id)}</option>`).join('');
      tpSkillEl.value = availSkills.some((s) => s.id === curS) ? curS : '';
      if (!tpSkillEl.value) filterSkill = '';
    }
    const atDivEl = document.getElementById('atDiv');
    const atSkillEl = document.getElementById('atSkill');
    if (atDivEl) {
      const cur = atDiv;
      atDivEl.innerHTML = `<option value="">All divisions (${dbDivisions.length})</option>` +
        dbDivisions.map((d) => `<option value="${esc(d)}">${esc((DEPTS[d]?.short || d).toUpperCase())}</option>`).join('');
      atDivEl.value = dbDivisions.includes(cur) ? cur : '';
    }
    if (atSkillEl) {
      const cur = atSkill;
      const avail = atDiv ? dbSkills.filter((s) => (s.divisions || []).includes(atDiv)) : dbSkills;
      atSkillEl.innerHTML = `<option value="">All skills (${avail.length})</option>` +
        avail.map((s) => `<option value="${esc(s.id)}">${esc(s.id)}</option>`).join('');
      atSkillEl.value = avail.some((s) => s.id === cur) ? cur : '';
    }
  }

  tpDivEl?.addEventListener('change', () => { filterDiv = tpDivEl.value; populateFilterSelects(); render(true); });
  tpSkillEl?.addEventListener('change', () => { filterSkill = tpSkillEl.value; render(true); });
  tpClrEl?.addEventListener('click', () => { filterDiv = ''; filterSkill = ''; populateFilterSelects(); render(true); });

  function matchesPanelFilters(t) {
    if (filterDiv && t.dept !== filterDiv) return false;
    if (filterSkill) {
      if (t.skill === filterSkill) return true;
      if (t.children?.some((c) => c.skill === filterSkill || c.children?.some((m) => m.skill === filterSkill))) return true;
      return false;
    }
    return true;
  }

  function render(structural) {
    const f = getFocused();
    P_.scope.textContent = (f && f !== 'brain') ? DEPTS[f].name : 'WHOLE OFFICE';
    P_.chips.innerHTML = chipsHTML();

    const all = scopedAll().filter(matchesPanelFilters);
    const matchedLeaves = all.filter((t) => t.children.length === 0).length;
    if (tpCntEl) tpCntEl.textContent = (filterDiv || filterSkill) ? `${matchedLeaves} matched` : `${tasks.length} rows`;
    let html = '';

    if (filter === 'itch') {
      const filteredItch = itchItems.filter((it) => itchFilter === 'all' || it.status === itchFilter);
      const bar = `
        <div class="itch-bar">
          <div class="itch-filters">
            <button class="itch-f${itchFilter === 'all' ? ' on' : ''}" data-if="all">All (${itchCounts.all || 0})</button>
            <button class="itch-f${itchFilter === 'open' ? ' on' : ''}" data-if="open">Open (${itchCounts.open || 0})</button>
            <button class="itch-f${itchFilter === 'done' ? ' on' : ''}" data-if="done">Solved (${itchCounts.done || 0})</button>
            <button class="itch-f${itchFilter === 'empty_slot' ? ' on' : ''}" data-if="empty_slot">Empty (${itchCounts.empty_slot || 0})</button>
          </div>
          <div class="itch-add">
            <input id="itchNewProb" placeholder="New itch problem…" style="flex:1;min-width:140px;">
            <input id="itchNewCat" placeholder="Category" style="width:82px;">
            <input id="itchNewScore" type="number" step="0.1" placeholder="Score" style="width:58px;">
            <button id="itchAddBtn">+ Add</button>
          </div>
        </div>
      `;
      const cards = filteredItch.map((it) => {
        const isDone = it.status === 'done';
        return `
          <div class="itch-card${isDone ? ' done' : ''}" data-itch-id="${esc(it.id)}">
            <div class="itch-top">
              <span class="itch-cat">${esc(it.category || 'Empty slot')} · ${esc(it.status.toUpperCase())}</span>
              ${it.itch_score != null ? `<span class="itch-score">ITCH ${esc(it.itch_score)}</span>` : ''}
            </div>
            <div class="itch-prob">${esc(it.problem || '(Empty slot — click Edit to fill)')}</div>
            <div class="itch-act">
              <button class="itch-btn ${isDone ? '' : 'solve'}" data-itch-act="${isDone ? 'reopen' : 'solve'}" data-id="${esc(it.id)}">${isDone ? 'Reopen' : '✓ Mark Solved'}</button>
              <button class="itch-btn" data-itch-edit="${esc(it.id)}">Edit</button>
            </div>
          </div>
        `;
      }).join('');
      P_.rows.innerHTML = bar + (cards || `<div class="tp-empty">No itch problems in this filter.</div>`);
      P_.rows.querySelectorAll('[data-if]').forEach((b) => b.addEventListener('click', () => { itchFilter = b.dataset.if; render(true); }));
      document.getElementById('itchAddBtn')?.addEventListener('click', () => {
        const prob = document.getElementById('itchNewProb')?.value.trim();
        const cat = document.getElementById('itchNewCat')?.value.trim();
        const sc = document.getElementById('itchNewScore')?.value;
        if (prob) itchAction({ action: 'add', problem: prob, category: cat || 'General', itch_score: sc });
      });
      P_.rows.querySelectorAll('[data-itch-act]').forEach((b) => b.addEventListener('click', () => {
        itchAction({ action: b.dataset.itchAct, id: b.dataset.id });
      }));
      P_.rows.querySelectorAll('[data-itch-edit]').forEach((b) => b.addEventListener('click', () => {
        const it = itchItems.find((x) => x.id === b.dataset.itchEdit);
        if (!it) return;
        const nextProb = prompt('Edit itch problem:', it.problem || '');
        if (nextProb !== null) itchAction({ action: 'edit', id: it.id, problem: nextProb });
      }));
      return;
    }

    if (filter === 'all') {
      const tops = all.filter((t) => !t.chunkParent).sort((a, b) => {
        const aUi = a.meta?.created_via === 'ui' ? 0 : 1;
        const bUi = b.meta?.created_via === 'ui' ? 0 : 1;
        if (aUi !== bUi) return aUi - bUi;
        if (aUi === 0) return b.addedAt - a.addedAt;
        return (a.meta?.rank ?? 999) - (b.meta?.rank ?? 999);
      });
      for (const m of tops) {
        const hasKids = m.children.length > 0;
        const isMainExp = expandedMains.has(m.id);
        const badge = m.level === 'main' || hasKids
          ? { cls: 'main', text: m.meta?.rank ? `MAIN #${m.meta.rank}` : 'MAIN' }
          : null;
        html += renderTaskRow(m, { showExpander: hasKids, isExpanded: isMainExp, badge });
        if (hasKids && isMainExp) {
          html += `<div class="tp-tree-children">`;
          for (const sub of m.children) {
            const subKids = sub.children.length > 0;
            const isSubExp = expandedSubs.has(sub.id);
            const subBadge = sub.level === 'subtask' || subKids ? { cls: 'sub', text: 'SUBTASK' } : null;
            html += renderTaskRow(sub, { indent: 1, showExpander: subKids, isExpanded: isSubExp, badge: subBadge });
            if (subKids && isSubExp) {
              html += `<div class="tp-sub-children">`;
              for (const micro of sub.children) {
                html += renderTaskRow(micro, { indent: 2 });
              }
              html += `</div>`;
            }
          }
          html += `</div>`;
        }
      }
    } else {
      const list = all.filter((t) => t.children.length === 0 && t.state === filter).slice(0, 120);
      html = list.map((t) => renderTaskRow(t)).join('');
    }

    P_.rows.innerHTML = html || `<div class="tp-empty">No tasks in this view.</div>`;

    P_.rows.querySelectorAll('[data-exp]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const id = btn.dataset.exp;
        const t = taskById.get(id);
        const set = t?.chunkParent ? expandedSubs : expandedMains;
        if (set.has(id)) set.delete(id); else set.add(id);
        render(true);
      });
    });

    P_.rows.querySelectorAll('[data-chk]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleComplete(btn.dataset.chk, btn);
      });
    });

    P_.rows.querySelectorAll('[data-open-detail]').forEach((el) => {
      el.addEventListener('click', () => openDetailModal(el.dataset.openDetail));
    });
  }

  function renderModal(taskId) {
    const t = taskById.get(taskId);
    if (!t || !modal) return;
    modalTaskId = taskId;
    const isDone = t.state === 'done' || t.sqlState === 'done';
    const a = agentOf(t.agent);
    const parent = t.chunkParent ? taskById.get(t.chunkParent) : null;

    M_.title.textContent = t.title;
    M_.meta.innerHTML = `
      <span class="tdm-pill">${esc(DEPTS[t.dept].short)}</span>
      <span class="tdm-pill">${esc(STATE_LABEL[t.state] || t.state)}</span>
      <span class="tdm-pill">Agent: ${esc(a.name)}</span>
      <span class="tdm-pill">Level: ${esc(t.level.toUpperCase())}</span>
      ${parent ? `<span class="tdm-pill">Parent: ${esc(parent.title)}</span>` : ''}
    `;

    M_.actions.innerHTML = `
      <button class="tdm-btn ${isDone ? '' : 'primary'}" id="tdmToggleBtn">${isDone ? 'Reopen (Mark Queued)' : '✓ Mark Complete'}</button>
      ${parent ? `<button class="tdm-btn" id="tdmParentBtn">Open Parent</button>` : ''}
    `;

    document.getElementById('tdmToggleBtn')?.addEventListener('click', (e) => toggleComplete(t.id, e.currentTarget));
    document.getElementById('tdmParentBtn')?.addEventListener('click', () => openDetailModal(parent.id));

    if (t.children.length > 0) {
      M_.children.innerHTML = `<div style="font-size:11px;font-weight:700;color:var(--grey);letter-spacing:.06em;">CHILD ITEMS (${t.children.length})</div>` +
        t.children.map((c) => {
          const cd = c.state === 'done' || c.sqlState === 'done';
          return `
            <div class="tdm-child${cd ? ' done' : ''}">
              <button class="t-chk${cd ? ' done' : ''}" data-mchk="${esc(c.id)}">${cd ? '✓' : ''}</button>
              <span class="tdm-ct" style="flex:1;cursor:pointer;" data-mopen="${esc(c.id)}">${esc(c.title)}</span>
              <span class="tdm-pill">${esc(STATE_LABEL[c.state] || c.state)}</span>
            </div>
          `;
        }).join('');

      M_.children.querySelectorAll('[data-mchk]').forEach((b) => b.addEventListener('click', () => toggleComplete(b.dataset.mchk, b)));
      M_.children.querySelectorAll('[data-mopen]').forEach((s) => s.addEventListener('click', () => openDetailModal(s.dataset.mopen)));
    } else {
      M_.children.innerHTML = t.description ? `<div style="font-size:12.5px;color:var(--grey);">${esc(t.description)}</div>` : '';
    }

    modal.classList.add('on');
  }

  function openDetailModal(taskId) {
    renderModal(taskId);
  }

  /* ---------- Company Kanban Board (B) ---------- */
  const el = document.createElement('div');
  el.id = 'board';
  document.body.appendChild(el);
  const dim = document.createElement('div');
  dim.id = 'boardDim';
  document.body.appendChild(dim);
  dim.addEventListener('click', close);

  const COLS = [['sched', 'SCHEDULED'], ['next', 'BACKLOG'], ['doing', 'IN PROGRESS'], ['waiting', 'WAITING ON APPROVAL'], ['done', 'DONE']];

  function cardHTML(t) {
    const a = agentOf(t.agent);
    const chip = DEPTS[t.dept].chip;
    const isDone = t.state === 'done';
    const av = `<span class="tk-av" style="border-color:${chip};background:${chip}55">${esc(a.name[0])}</span>`;
    const meta = isDone
      ? `<span class="tk-tick">✓</span><span>${esc(a.name)}</span><span class="tk-pct">DONE</span>`
      : `${av}<span>${esc(a.name)}</span><span class="tk-pct">${esc((t.level || 'task').toUpperCase())}</span>`;
    return `<div class="tk ${t.state === 'scheduled' ? 'sched scheduled' : t.state}" data-id="${esc(t.id)}" data-dept="${esc(t.dept)}">
      <div class="tk-t">${esc(t.title)}</div><div class="tk-m">${meta}</div></div>`;
  }

  function companyHTML() {
    const leaves = leafTasks();
    const c = countsFor(leaves);
    const doneCount = v2Stats?.doneCount ?? c.done;
    const schedCount = c.sched;
    const doingCount = c.doing;
    const nextCount = c.next;
    const waitCount = c.waiting;

    return `<div class="bd-head">
        <span class="b-name"><span class="bd-title">Tyler Tower</span>Today's board</span>
        <span class="bd-stats"><span>SCHEDULED<b>${schedCount}</b></span><span>IN PROGRESS<b>${doingCount}</b></span><span>BACKLOG<b>${nextCount}</b></span><span>WAITING<b>${waitCount}</b></span><span>DONE<b>${doneCount}</b></span></span></div>
      <div class="bd-lanes"><div class="lh"></div>${COLS.map(([, lab]) => `<div class="lh">${lab}</div>`).join('')}
      ${DEPT_KEYS.map((k) => {
        const d = DEPTS[k], n = AGENTS.filter((a) => a.dept === k).length;
        return `<div class="ld"><span><span class="dot" style="background:${d.chip}"></span>${d.short}</span><b>${n} agents</b></div>` +
          COLS.map(([st]) => {
            const targetState = st === 'sched' ? 'scheduled' : st;
            const list = leaves.filter((t) => t.dept === k && t.state === targetState);
            const show = list.slice(0, 3);
            return `<div class="lc">${show.map(cardHTML).join('')}${list.length > 3 ? `<div class="more" data-more-dept="${k}" data-more-st="${st}" style="cursor:pointer;">+${list.length - 3} more</div>` : ''}</div>`;
          }).join('');
      }).join('')}</div>`;
  }

  function renderBoard() {
    if (!board.open) return;
    el.innerHTML = companyHTML();
    el.querySelectorAll('.tk[data-id]').forEach((card) => {
      card.addEventListener('click', () => openDetailModal(card.dataset.id));
    });
    el.querySelectorAll('.more[data-more-dept]').forEach((m) => {
      m.addEventListener('click', () => {
        filter = m.dataset.moreSt;
        close();
        openFor(m.dataset.moreDept);
        render(true);
      });
    });
  }

  const board = { open: false };
  function open() {
    board.open = true;
    el.className = 'company';
    renderBoard();
    requestAnimationFrame(() => requestAnimationFrame(() => { if (!board.open) return; el.classList.add('on'); dim.classList.add('on'); }));
  }
  function close() { if (!board.open) return; board.open = false; el.classList.remove('on'); dim.classList.remove('on'); }
  function toggle() { board.open ? close() : open(); }
  const isOpen = () => board.open;
  const boardWidth = () => 0;
  function openFor(k) { if (getFocused() !== k) enterFocus(k); }
  function onFocusChange(k) { if (board.open) close(); if (k && k !== 'brain') setDept(k); render(true); }

  // Phase 2: Submit new tasks directly to SQLite via POST /api/v2/tasks (never fails on missing claude CLI)
  async function submit() {
    let title = P_.input.value.trim();
    if (!title) return;
    title = title.charAt(0).toUpperCase() + title.slice(1);
    if (live) {
      P_.input.value = ''; P_.input.disabled = true; P_.add.disabled = true;
      try {
        const r = await fetch('/api/v2/tasks', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            division: dept,
            title,
            model: chosenModel() || undefined,
            effort: effortSend(),
            team: teamOn || undefined,
          }),
        });
        const j = await r.json();
        if (!r.ok) throw new Error(j.error || r.statusText);
        const agName = j.task?.assigned_agent ? agentOf(j.task.assigned_agent).name : DEPTS[dept].short;
        say(`Queued — <b>${esc(agName)}</b> has it (saved to SQLite).`);
        await fetchV2Tasks(true);
        if (typeof window.TYLER_V2_REFRESH === 'function') {
          await window.TYLER_V2_REFRESH();
        }
      } catch (e) {
        say(`Could not queue task: ${esc(e.message)}`, 'err');
      }
      P_.input.disabled = false; P_.add.disabled = false; P_.input.blur();
    }
  }

  P_.add.addEventListener('click', submit);
  P_.input.addEventListener('input', grow);
  P_.input.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); } });
  P_.bigBtn.addEventListener('click', openBig);
  B_.close.addEventListener('click', closeBig);
  B_.add.addEventListener('click', () => { P_.input.value = B_.in.value; closeBig(); submit(); });
  big.addEventListener('click', (e) => { if (e.target === big) closeBig(); });
  B_.in.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Escape') { e.preventDefault(); closeBig(); } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); P_.input.value = B_.in.value; closeBig(); submit(); } });

  async function connect() {
    if (!API) return;
    try {
      const h = await (await fetch(API + '/health')).json();
      if (h.ok) {
        setOfficeModel(h.model);
        setOfficeEffort(h.effort);
        if (brain) { try { brain.setGraph(await (await fetch(API + '/brain')).json()); } catch {} }
        if (onLive) onLive(h);
      }
    } catch {}
    await fetchV2Tasks();
    await fetchItch();
    setInterval(fetchV2Tasks, 4000);
  }
  connect();

  function tick() {}
  function onStuck() {}
  function onResolve() {}
  function handleChat() { return null; }
  function addTask() { return null; }
  function rowHTML() { return ''; }
  function railFor(id) {
    return tasks.filter((t) => t.agent === id && t.children.length === 0).slice(0, 6);
  }
  function syncPills() { syncBadges(); }

  const calendar = initCalendar({
    tasks, routines, agentOf, DEPTS, DEPT_KEYS, RT_DEPTS,
    rtRefuse: (k) => `${DEPTS[k]?.name || k} routines unavailable`,
    create: async () => ({ ok: false, error: 'Use Phase 2 task creation' }),
    createRoutine: async () => ({ ok: false, error: 'Unavailable' }),
    cancelTask: async () => false,
    rtAct: async () => {},
    openAgent: (id, tab) => openAgent && openAgent(id, tab),
    esc,
    isLive: () => live,
    officeModel: () => officeModel,
    MODEL_KEYS,
    modelName,
    business: () => document.title.replace(/ — Tyler Tower$/, ''),
    currentDept: () => dept,
  });

  function openAllTasks() {
    const ov = document.getElementById('allTasksOv');
    if (!ov) return;
    ov.classList.add('on');
    document.body.classList.add('modalOpen');
    populateFilterSelects();
    renderAllTasksPage();
  }

  function renderAllTasksPage() {
    const ov = document.getElementById('allTasksOv');
    if (!ov || !ov.classList.contains('on')) return;
    const listEl = document.getElementById('atList');
    const pagerEl = document.getElementById('atPager');
    const countEl = document.getElementById('atCount');
    const badgeEl = document.getElementById('atBadge');
    if (!listEl) return;

    const q = atSearch.trim().toLowerCase();
    const hasFilter = Boolean(q || atDiv || atSkill || atStatus);
    let rowsToShow;

    if (!hasFilter) {
      // Hierarchical top-level mains + standalone tasks (expandable main > subtask > micro-task)
      rowsToShow = tasks.filter((t) => !t.chunkParent).sort((a, b) => (a.meta?.rank ?? 999) - (b.meta?.rank ?? 999));
    } else {
      rowsToShow = tasks.filter((t) => {
        if (atDiv && t.dept !== atDiv) return false;
        if (atSkill && t.skill !== atSkill) return false;
        if (atStatus && t.state !== atStatus) return false;
        if (q && !t.title.toLowerCase().includes(q) && !String(t.description || '').toLowerCase().includes(q)) return false;
        return true;
      });
    }

    const pageSize = 50;
    const totalPages = Math.max(1, Math.ceil(rowsToShow.length / pageSize));
    if (atPage >= totalPages) atPage = totalPages - 1;
    const slice = rowsToShow.slice(atPage * pageSize, (atPage + 1) * pageSize);

    if (badgeEl) badgeEl.textContent = `${tasks.length} TASKS`;
    if (countEl) countEl.textContent = `Showing ${slice.length} of ${rowsToShow.length} (${tasks.length} total in SQLite)`;

    let html = '';
    for (const m of slice) {
      const hasKids = !hasFilter && m.children.length > 0;
      const isMainExp = expandedMains.has(m.id);
      const badge = m.level === 'main' || m.children.length > 0
        ? { cls: 'main', text: m.meta?.rank ? `MAIN #${m.meta.rank}` : 'MAIN' }
        : (m.level === 'subtask' ? { cls: 'sub', text: 'SUBTASK' } : null);
      html += renderTaskRow(m, { showExpander: hasKids, isExpanded: isMainExp, badge });
      if (hasKids && isMainExp) {
        html += `<div class="tp-tree-children">`;
        for (const sub of m.children) {
          const subKids = sub.children.length > 0;
          const isSubExp = expandedSubs.has(sub.id);
          html += renderTaskRow(sub, { indent: 1, showExpander: subKids, isExpanded: isSubExp, badge: { cls: 'sub', text: 'SUBTASK' } });
          if (subKids && isSubExp) {
            html += `<div class="tp-sub-children">`;
            for (const micro of sub.children) html += renderTaskRow(micro, { indent: 2 });
            html += `</div>`;
          }
        }
        html += `</div>`;
      }
    }
    listEl.innerHTML = html || `<div class="tp-empty">No matching tasks.</div>`;

    listEl.querySelectorAll('[data-exp]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const id = btn.dataset.exp;
        const t = taskById.get(id);
        const set = t?.chunkParent ? expandedSubs : expandedMains;
        if (set.has(id)) set.delete(id); else set.add(id);
        renderAllTasksPage();
      });
    });
    listEl.querySelectorAll('[data-chk]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleComplete(btn.dataset.chk, btn);
      });
    });
    listEl.querySelectorAll('[data-open-detail]').forEach((el) => {
      el.addEventListener('click', () => openDetailModal(el.dataset.openDetail));
    });

    if (pagerEl) {
      pagerEl.innerHTML = `
        <button type="button" class="ov-btn-sm" id="atPrev" ${atPage <= 0 ? 'disabled' : ''}>← Prev</button>
        <span style="font-family:var(--mono);font-size:11.5px;">Page ${atPage + 1} of ${totalPages}</span>
        <button type="button" class="ov-btn-sm" id="atNext" ${atPage >= totalPages - 1 ? 'disabled' : ''}>Next →</button>
      `;
      document.getElementById('atPrev')?.addEventListener('click', () => { if (atPage > 0) { atPage--; renderAllTasksPage(); } });
      document.getElementById('atNext')?.addEventListener('click', () => { if (atPage < totalPages - 1) { atPage++; renderAllTasksPage(); } });
    }
  }

  document.getElementById('atSearch')?.addEventListener('input', (e) => { atSearch = e.target.value; atPage = 0; renderAllTasksPage(); });
  document.getElementById('atDiv')?.addEventListener('change', (e) => { atDiv = e.target.value; atPage = 0; populateFilterSelects(); renderAllTasksPage(); });
  document.getElementById('atSkill')?.addEventListener('change', (e) => { atSkill = e.target.value; atPage = 0; renderAllTasksPage(); });
  document.getElementById('atStatus')?.addEventListener('change', (e) => { atStatus = e.target.value; atPage = 0; renderAllTasksPage(); });
  document.getElementById('atClear')?.addEventListener('click', () => {
    atSearch = ''; atDiv = ''; atSkill = ''; atStatus = ''; atPage = 0;
    const s = document.getElementById('atSearch'); if (s) s.value = '';
    const st = document.getElementById('atStatus'); if (st) st.value = '';
    populateFilterSelects();
    renderAllTasksPage();
  });

  return {
    tick, toggle, open, close, openFor, isOpen, boardWidth, onFocusChange, openAllTasks,
    onStuck, onResolve, calendar, createScheduled: async () => ({ ok: false }),
    cancelScheduled: async () => false, handleChat, addTask, revise: () => {},
    rowHTML, setDept, tasks, panelWidth: () => panel.offsetWidth,
    isLive: () => live, routines, addRoutine: () => {}, rtAct: () => {},
    railFor, syncPills, refresh: fetchV2Tasks,
    resolveLive: () => {}, pendingReject: () => {}, rejectLive: () => {},
    officeModel: () => officeModel, chosenModel, chosenEffort,
  };
}

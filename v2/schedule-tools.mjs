// Tyler Tower v2 — Phase 8F schedule tools: reminders and standing page watches.
// remind.create / watch.create / watch.stop are [W] (queued, execute on approval).
// remind.list / watch.list are [R] (run immediately, logged).
import { nowIso } from './db.mjs';

export class ScheduleToolError extends Error {
  constructor(message, code = 'INVALID_INPUT') {
    super(message);
    this.name = 'ScheduleToolError';
    this.code = code;
  }
}

export const SCHEDULE_TOOLS = {
  'remind.create': { level: 'W', description: 'Create a local reminder (once/daily/weekly)' },
  'remind.list': { level: 'R', description: 'List active reminders' },
  'watch.create': { level: 'W', description: 'Watch a page and notify when its text changes' },
  'watch.list': { level: 'R', description: 'List page watches and their status' },
  'watch.stop': { level: 'W', description: 'Stop a standing watch by id' },
};

const REPEATS = ['once', 'daily', 'weekly'];

export function isScheduleTool(tool) {
  return Object.hasOwn(SCHEDULE_TOOLS, tool);
}

export function scheduleToolLevel(tool) {
  return SCHEDULE_TOOLS[tool]?.level || null;
}

export function listScheduleTools() {
  return Object.entries(SCHEDULE_TOOLS).map(([id, def]) => ({ id, ...def }));
}

export function summarizeScheduleInput(tool, input = {}) {
  if (tool === 'remind.create') {
    return `${String(input?.title || '').slice(0, 120)} @ ${input?.at || '(no time)'}`;
  }
  if (tool === 'remind.list' || tool === 'watch.list') return tool;
  if (tool === 'watch.stop') return String(input?.id || '(no id)');
  return `${String(input?.url || '').slice(0, 180)}${input?.label ? ` (${String(input.label).slice(0, 60)})` : ''}`;
}

function validatedHttpUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) throw new ScheduleToolError('URL is required (url)', 'INVALID_URL');
  let u;
  try { u = new URL(s); } catch { throw new ScheduleToolError(`Invalid URL: ${s.slice(0, 120)}`, 'INVALID_URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new ScheduleToolError('Only http/https URLs are allowed', 'INVALID_URL');
  }
  return u.toString();
}

function validatedReminder(input) {
  const title = String(input?.title || '').trim();
  if (!title) throw new ScheduleToolError('title is required', 'INVALID_INPUT');
  if (title.length > 200) throw new ScheduleToolError('title is too long (max 200 chars)', 'INVALID_INPUT');
  const at = String(input?.at || '').trim();
  const dueMs = Date.parse(at);
  if (!at || !Number.isFinite(dueMs)) throw new ScheduleToolError('at must be an ISO date/time', 'INVALID_INPUT');
  const repeat = String(input?.repeat || 'once').trim().toLowerCase();
  if (!REPEATS.includes(repeat)) throw new ScheduleToolError(`repeat must be one of ${REPEATS.join('/')}`, 'INVALID_INPUT');
  return { title, due: new Date(dueMs).toISOString(), dueMs, repeat };
}

export function preflightScheduleTool(tool, input) {
  if (!isScheduleTool(tool)) throw new ScheduleToolError(`Unknown schedule tool: ${tool}`, 'UNKNOWN_TOOL');
  if (tool === 'remind.create') {
    const r = validatedReminder(input);
    if (r.dueMs < Date.now() - 60000) throw new ScheduleToolError('that time has passed — pick a time still ahead', 'INVALID_INPUT');
  }
  if (tool === 'watch.create') {
    validatedHttpUrl(input?.url);
    const label = String(input?.label || '').trim();
    if (label.length > 120) throw new ScheduleToolError('label is too long (max 120 chars)', 'INVALID_INPUT');
  }
  if (tool === 'watch.stop' && !String(input?.id || '').trim()) {
    throw new ScheduleToolError('id is required (see watch.list)', 'INVALID_INPUT');
  }
}

function newId(prefix) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

export async function runScheduleTool({ db, tool, input = {} }) {
  if (!isScheduleTool(tool)) throw new ScheduleToolError(`Unknown schedule tool: ${tool}`, 'UNKNOWN_TOOL');
  const ts = nowIso();

  switch (tool) {
    case 'remind.create': {
      const r = validatedReminder(input);
      const id = newId('rem');
      db.prepare(
        'INSERT INTO reminders (id, title, due_at, repeat, status, created_at) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(id, r.title, r.due, r.repeat, 'active', ts);
      return {
        status: 'ok',
        result: `${r.title} @ ${r.due}${r.repeat !== 'once' ? ` (${r.repeat})` : ''}`,
        data: { id, title: r.title, dueAt: r.due, repeat: r.repeat },
      };
    }

    case 'remind.list': {
      const rows = db.prepare(
        "SELECT id, title, due_at, repeat, fired_at FROM reminders WHERE status = 'active' ORDER BY due_at LIMIT 50"
      ).all();
      return { status: 'ok', result: `${rows.length} active reminder(s)`, data: { reminders: rows } };
    }

    case 'watch.create': {
      const url = validatedHttpUrl(input.url);
      const label = String(input.label || '').trim() || url;
      const id = newId('watch');
      db.prepare(`
        INSERT INTO watches (id, url, label, status, last_hash, last_checked_at, created_at)
        VALUES (?, ?, ?, 'active', '', NULL, ?)
      `).run(id, url, label, ts);
      return {
        status: 'ok',
        result: `watching ${label} · baseline on first check (≤30s)`,
        data: { id, url, label, hasBaseline: false },
      };
    }

    case 'watch.list': {
      const rows = db.prepare(
        'SELECT id, url, label, status, last_checked_at, last_changed_at FROM watches ORDER BY (status != \'active\'), created_at DESC LIMIT 50'
      ).all();
      const active = rows.filter((r) => r.status === 'active').length;
      return { status: 'ok', result: `${active} active watch(es)`, data: { watches: rows } };
    }

    case 'watch.stop': {
      const id = String(input.id || '').trim();
      const res = db.prepare("UPDATE watches SET status = 'stopped' WHERE id = ? AND status = 'active'").run(id);
      if (res.changes === 0) return { status: 'not_found', result: `no active watch with id ${id}` };
      return { status: 'ok', result: `stopped ${id}`, data: { id } };
    }

    default:
      throw new ScheduleToolError(`Unknown schedule tool: ${tool}`, 'UNKNOWN_TOOL');
  }
}

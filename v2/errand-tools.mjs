// Tyler Tower v2 — Phase 8I errand tools (local only).
// Real maths on real candidate options: add [W], list [R], compare by unit price [R],
// prepare an order sheet [W] that stops dead before payment, and a night nudge [R]
// built from the real queue. Nothing is ordered, booked or paid — ever, by this code.
import fs from 'node:fs';
import path from 'node:path';
import { nowIso } from './db.mjs';
import { resolveSafePath } from './folder-guard.mjs';

export class ErrandToolError extends Error {
  constructor(message, code = 'INVALID_INPUT') {
    super(message);
    this.name = 'ErrandToolError';
    this.code = code;
  }
}

export const ERRAND_TOOLS = {
  'errand.add': { level: 'W', description: 'Save a price candidate (shop/food/flight/hotel/ride/gift)' },
  'errand.list': { level: 'R', description: 'List saved errand options' },
  'errand.compare': { level: 'R', description: 'Rank options by real unit price (no FX guessing)' },
  'errand.order': { level: 'W', description: 'Prepare an order sheet with totals — stops before payment' },
  'errand.night': { level: 'R', description: 'One small step from the real queue + one kind question' },
};

const KINDS = new Set(['shop', 'food', 'flight', 'hotel', 'ride', 'gift']);
const CONTROL = /[\u0000-\u001F\u007F]/;
const CONTROL_IN_TEXT = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

export function isErrandTool(tool) {
  return Object.hasOwn(ERRAND_TOOLS, tool);
}

export function errandToolLevel(tool) {
  return ERRAND_TOOLS[tool]?.level || null;
}

export function listErrandTools() {
  return Object.entries(ERRAND_TOOLS).map(([id, def]) => ({ id, ...def }));
}

export function summarizeErrandInput(tool, input = {}) {
  if (tool === 'errand.add') {
    return `${input?.kind || '?'}: ${String(input?.title || '').slice(0, 100)} ${input?.price ?? '?'} ${String(input?.currency || '').toUpperCase()}`;
  }
  if (tool === 'errand.order') {
    const ids = Array.isArray(input?.ids) ? input.ids : String(input?.ids || '').split(',');
    return `${ids.filter((s) => String(s).trim()).length} item(s)`;
  }
  if (tool === 'errand.compare') return String(input?.kind || '(all kinds)');
  if (tool === 'errand.list') return `${input?.kind || 'all'} · ${input?.status || 'candidate'}`;
  return tool;
}

function validatedCurrency(raw, field = 'currency') {
  const s = String(raw || '').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(s)) throw new ErrandToolError(`${field} must be a 3-letter code (e.g. INR)`, 'INVALID_INPUT');
  return s;
}

function validatedKind(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!KINDS.has(s)) throw new ErrandToolError(`kind must be one of ${[...KINDS].join('/')}`, 'INVALID_INPUT');
  return s;
}

function validatedUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.length > 500) throw new ErrandToolError('url is too long (max 500 chars)', 'INVALID_INPUT');
  let u;
  try { u = new URL(s); } catch { throw new ErrandToolError(`Invalid URL: ${s.slice(0, 120)}`, 'INVALID_URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new ErrandToolError('Only http/https URLs are allowed', 'INVALID_URL');
  return u.toString();
}

function validatedAdd(input) {
  const kind = validatedKind(input?.kind);
  const title = String(input?.title || '').trim();
  if (!title) throw new ErrandToolError('title is required', 'INVALID_INPUT');
  if (title.length > 200) throw new ErrandToolError('title is too long (max 200 chars)', 'INVALID_INPUT');
  if (CONTROL.test(title)) throw new ErrandToolError('title contains control characters', 'INVALID_INPUT');
  const price = Number(input?.price);
  if (!Number.isFinite(price) || price < 0 || price > 1e9) {
    throw new ErrandToolError('price must be a number from 0 to 1e9', 'INVALID_INPUT');
  }
  const currency = validatedCurrency(input?.currency);
  const qty = input?.qty === undefined ? 1 : Number(input.qty);
  if (!Number.isInteger(qty) || qty < 1 || qty > 999) throw new ErrandToolError('qty must be an integer from 1 to 999', 'INVALID_INPUT');
  const url = validatedUrl(input?.url);
  const note = String(input?.note || '').trim();
  if (note.length > 1000) throw new ErrandToolError('note is too long (max 1000 chars)', 'INVALID_INPUT');
  if (CONTROL_IN_TEXT.test(note)) throw new ErrandToolError('note contains control characters', 'INVALID_INPUT');
  return { kind, title, price, currency, qty, url, note };
}

function parseIds(raw) {
  const list = Array.isArray(raw) ? raw : String(raw || '').split(',');
  const ids = [...new Set(list.map((s) => String(s).trim()).filter(Boolean))];
  if (!ids.length) throw new ErrandToolError('ids is required (comma-separated errand ids)', 'INVALID_INPUT');
  if (ids.length > 20) throw new ErrandToolError('too many items (max 20)', 'INVALID_INPUT');
  return ids;
}

export function preflightErrandTool(tool, input) {
  if (!isErrandTool(tool)) throw new ErrandToolError(`Unknown errand tool: ${tool}`, 'UNKNOWN_TOOL');
  if (tool === 'errand.add') validatedAdd(input);
  if (tool === 'errand.compare') validatedKind(input?.kind);
  if (tool === 'errand.list' && input?.kind) validatedKind(input.kind);
  if (tool === 'errand.order') {
    parseIds(input?.ids);
    const note = String(input?.note || '').trim();
    if (note.length > 1000) throw new ErrandToolError('note is too long (max 1000 chars)', 'INVALID_INPUT');
  }
}

function money(currency, n) {
  return `${currency} ${n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

const NIGHT_QUESTIONS = [
  'What is one thing today that went even slightly better than you expected?',
  'Who did you help this week — and who helped you?',
  'What would make tomorrow 10 minutes lighter?',
  'What are you carrying tonight that you could put down until Monday?',
  'Which win this week are you not letting yourself count yet?',
  'What is one small thing you keep avoiding that takes under 15 minutes?',
  'Who could you ask for help before you need it?',
];

export function runErrandTool({ db, allowedDir, tool, input = {} }) {
  if (!isErrandTool(tool)) throw new ErrandToolError(`Unknown errand tool: ${tool}`, 'UNKNOWN_TOOL');

  if (tool === 'errand.add') {
    const v = validatedAdd(input);
    const id = `err-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    db.prepare(`
      INSERT INTO errand_options (id, kind, title, price, currency, qty, url, note, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'candidate', ?)
    `).run(id, v.kind, v.title, v.price, v.currency, v.qty, v.url, v.note, nowIso());
    return {
      status: 'ok',
      result: `${v.kind}: ${v.title} · ${money(v.currency, v.price)} for ${v.qty} (${money(v.currency, v.price / v.qty)}/unit)`,
      data: { id, ...v },
    };
  }

  if (tool === 'errand.list') {
    const where = [];
    const params = [];
    if (input?.kind) { where.push('kind = ?'); params.push(validatedKind(input.kind)); }
    const status = String(input?.status || 'candidate').trim().toLowerCase();
    if (!['candidate', 'chosen', 'dropped'].includes(status)) {
      throw new ErrandToolError('status must be candidate/chosen/dropped', 'INVALID_INPUT');
    }
    where.push('status = ?');
    params.push(status);
    const rows = db.prepare(
      `SELECT id, kind, title, price, currency, qty, url, note, status, created_at FROM errand_options
       WHERE ${where.join(' AND ')} ORDER BY kind, price ASC LIMIT 100`
    ).all(...params);
    return {
      status: 'ok',
      result: `${rows.length} ${status} option(s)${input?.kind ? ` in ${input.kind}` : ''}`,
      data: { options: rows.map((r) => ({ ...r, unitPrice: r.price / r.qty, total: r.price })) },
    };
  }

  if (tool === 'errand.compare') {
    const kind = validatedKind(input?.kind);
    const rows = db.prepare(
      "SELECT id, title, price, currency, qty, url FROM errand_options WHERE kind = ? AND status = 'candidate'"
    ).all(kind);
    const groups = {};
    for (const r of rows) {
      (groups[r.currency] ||= []).push({ id: r.id, title: r.title, unitPrice: r.price / r.qty, qty: r.qty, total: r.price, url: r.url });
    }
    const currencies = Object.keys(groups).sort();
    for (const c of currencies) {
      groups[c].sort((a, b) => a.unitPrice - b.unitPrice || a.total - b.total || a.title.localeCompare(b.title));
    }
    const picks = currencies.map((c) => `${groups[c][0].title} at ${money(c, groups[c][0].unitPrice)}/unit`);
    return {
      status: 'ok',
      result: rows.length
        ? `${rows.length} option(s) in ${currencies.length} currenc${currencies.length === 1 ? 'y' : 'ies'} · best: ${picks.join(' · ')} (no FX guessing)`
        : `0 candidate options for ${kind} — add some with errand.add`,
      data: { kind, groups, currencies },
    };
  }

  if (tool === 'errand.order') {
    const ids = parseIds(input?.ids);
    const note = String(input?.note || '').trim();
    if (note.length > 1000) throw new ErrandToolError('note is too long (max 1000 chars)', 'INVALID_INPUT');
    const placeholders = ids.map(() => '?').join(', ');
    const rows = db.prepare(
      `SELECT id, kind, title, price, currency, qty, url FROM errand_options WHERE id IN (${placeholders}) AND status != 'dropped'`
    ).all(...ids);
    const missing = ids.filter((id) => !rows.some((r) => r.id === id));
    if (missing.length) throw new ErrandToolError(`unknown or dropped id(s): ${missing.join(', ')}`, 'NOT_FOUND');
    const currencies = [...new Set(rows.map((r) => r.currency))];
    if (currencies.length > 1) {
      throw new ErrandToolError(`mixed currencies (${currencies.join(', ')}) — one order, one currency; nothing written`, 'INVALID_INPUT');
    }
    const currency = currencies[0];
    const kinds = [...new Set(rows.map((r) => r.kind))];
    const kindLabel = kinds.length === 1 ? kinds[0] : 'mixed';
    const total = rows.reduce((sum, r) => sum + r.price, 0);
    const stamp = new Date().toISOString().slice(0, 10);
    const fileName = `order-${stamp.replace(/-/g, '')}-${kindLabel}.md`;
    const abs = resolveSafePath(allowedDir, path.join('errands', fileName));
    fs.mkdirSync(path.dirname(abs), { recursive: true });

    const lines = [
      `# Order sheet — ${kindLabel} — ${stamp}`,
      '',
      '> PREPARED ONLY — nothing was ordered, nothing was paid. Payment and checkout are [X] and stay with you.',
      '',
      '| Item | Qty | Unit price | Total |',
      '| --- | --- | --- | --- |',
      ...rows.map((r) => `| ${r.title} | ${r.qty} | ${money(r.currency, r.price / r.qty)} | ${money(r.currency, r.price)} |`),
      '',
      `**Total: ${money(currency, total)}**`,
      '',
    ];
    const sources = rows.filter((r) => r.url).map((r) => `- ${r.url}`);
    if (sources.length) lines.push('Sources:', ...sources, '');
    if (note) lines.push(`Notes: ${note}`, '');
    fs.writeFileSync(abs, lines.join('\n'), 'utf8');

    const rel = path.relative(allowedDir, abs);
    return {
      status: 'ok',
      result: `${rel} · ${rows.length} item(s) · total ${money(currency, total)} · PREPARED ONLY, nothing ordered or paid`,
      data: {
        path: rel,
        currency,
        total,
        items: rows.map((r) => ({ id: r.id, title: r.title, qty: r.qty, unitPrice: r.price / r.qty, total: r.price })),
      },
    };
  }

  // errand.night
  const best = db.prepare(`
    SELECT id, title, division, estimated_minutes FROM tasks
    WHERE state = 'queued' AND source_list != 'system'
    ORDER BY estimated_minutes ASC, COALESCE(priority, 50) DESC, created_at ASC
    LIMIT 1
  `).get();
  const dayOfYear = Math.floor((Date.now() - Date.UTC(new Date().getUTCFullYear(), 0, 0)) / 86400000);
  const question = NIGHT_QUESTIONS[dayOfYear % NIGHT_QUESTIONS.length];
  const step = best
    ? { title: best.title, minutes: Math.max(1, Number(best.estimated_minutes) || 30), division: best.division, id: best.id }
    : { title: 'Write one small task for tomorrow on the board', minutes: 5, division: null, id: null };
  return {
    status: 'ok',
    result: `Small step: "${step.title}" (${step.minutes}m) · Kind question: ${question}`,
    data: { step, question, source: best ? 'queue' : 'empty-queue' },
  };
}

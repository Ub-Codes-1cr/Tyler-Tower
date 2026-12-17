// Tyler Tower v2 — Phase 8H calendar tools (local .ics only).
// Google Calendar is BLOCKED until the owner reconnects Google; nothing here is synced or faked.
// cal.list / cal.free [R] read every *.ics in work/calendar; cal.add [W] appends a real VEVENT
// to work/calendar/tyler.ics and warns about overlapping events.
import fs from 'node:fs';
import path from 'node:path';
import { resolveSafePath } from './folder-guard.mjs';

export class CalendarToolError extends Error {
  constructor(message, code = 'INVALID_INPUT') {
    super(message);
    this.name = 'CalendarToolError';
    this.code = code;
  }
}

export const CALENDAR_TOOLS = {
  'cal.list': { level: 'R', description: 'Upcoming events from local .ics files (Google sync BLOCKED)' },
  'cal.free': { level: 'R', description: 'Free slots for a day from local .ics (Google sync BLOCKED)' },
  'cal.add': { level: 'W', description: 'Add an event to work/calendar/tyler.ics (warns on overlap)' },
};

const CAL_DIR = 'calendar';
const CAL_FILE = 'tyler.ics';
const DEFAULT_WINDOW_START_HOUR = 9;
const DEFAULT_WINDOW_END_HOUR = 19;

export function isCalendarTool(tool) {
  return Object.hasOwn(CALENDAR_TOOLS, tool);
}

export function calendarToolLevel(tool) {
  return CALENDAR_TOOLS[tool]?.level || null;
}

export function listCalendarTools() {
  return Object.entries(CALENDAR_TOOLS).map(([id, def]) => ({ id, ...def }));
}

export function summarizeCalendarInput(tool, input = {}) {
  if (tool === 'cal.add') {
    return `${String(input?.title || '').slice(0, 100)} @ ${input?.start || '(no start)'}`;
  }
  if (tool === 'cal.free') return String(input?.day || 'today');
  return tool;
}

const CONTROL = /[\u0000-\u001F\u007F]/;
const CONTROL_IN_TEXT = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

function validatedAdd(input) {
  const title = String(input?.title || '').trim();
  if (!title) throw new CalendarToolError('title is required', 'INVALID_INPUT');
  if (title.length > 200) throw new CalendarToolError('title is too long (max 200 chars)', 'INVALID_INPUT');
  if (CONTROL.test(title)) throw new CalendarToolError('title contains control characters', 'INVALID_INPUT');
  const startMs = Date.parse(String(input?.start || '').trim());
  if (!Number.isFinite(startMs)) throw new CalendarToolError('start must be an ISO date/time', 'INVALID_INPUT');
  const endMs = Date.parse(String(input?.end || '').trim());
  if (!Number.isFinite(endMs)) throw new CalendarToolError('end must be an ISO date/time', 'INVALID_INPUT');
  if (endMs <= startMs) throw new CalendarToolError('end must be after start', 'INVALID_INPUT');
  if (endMs - startMs > 24 * 3600000) throw new CalendarToolError('event is longer than 24h', 'INVALID_INPUT');
  const location = String(input?.location || '').trim();
  if (location.length > 200) throw new CalendarToolError('location is too long (max 200 chars)', 'INVALID_INPUT');
  if (CONTROL.test(location)) throw new CalendarToolError('location contains control characters', 'INVALID_INPUT');
  const description = String(input?.description || '');
  if (description.length > 2000) throw new CalendarToolError('description is too long (max 2000 chars)', 'INVALID_INPUT');
  if (CONTROL_IN_TEXT.test(description)) throw new CalendarToolError('description contains control characters', 'INVALID_INPUT');
  return { title, startMs, endMs, location, description };
}

function parseDay(input) {
  const raw = String(input?.day || '').trim();
  const now = new Date();
  if (!raw) return new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const [y, m, d] = raw.split('-').map(Number);
    const dt = new Date(y, m - 1, d);
    return Number.isNaN(dt.getTime()) ? null : dt;
  }
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return null;
  const dt = new Date(ms);
  return new Date(dt.getFullYear(), dt.getMonth(), dt.getDate());
}

function validatedFree(input) {
  const day = parseDay(input);
  if (!day) throw new CalendarToolError('day must be YYYY-MM-DD or an ISO date', 'INVALID_INPUT');
  const raw = input?.minMinutes === undefined ? 30 : Number(input.minMinutes);
  if (!Number.isInteger(raw) || raw < 5 || raw > 240) {
    throw new CalendarToolError('minMinutes must be an integer between 5 and 240', 'INVALID_INPUT');
  }
  return { day, minMinutes: raw };
}

export function preflightCalendarTool(tool, input) {
  if (!isCalendarTool(tool)) throw new CalendarToolError(`Unknown calendar tool: ${tool}`, 'UNKNOWN_TOOL');
  if (tool === 'cal.add') validatedAdd(input);
  if (tool === 'cal.free') validatedFree(input);
}

// --- ICS -------------------------------------------------------------------

function escapeIcs(text) {
  return String(text)
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n|\r|\n/g, '\\n');
}

function unescapeIcs(text) {
  return String(text).replace(/\\([\\;,nN])/g, (_, ch) => (ch === 'n' || ch === 'N' ? '\n' : ch));
}

function basicUtc(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}T${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
}

function foldLine(line) {
  const out = [];
  let rest = line;
  while (rest.length > 73) {
    out.push(rest.slice(0, 73));
    rest = ' ' + rest.slice(73);
  }
  out.push(rest);
  return out.join('\r\n');
}

function buildVevent(ev) {
  const lines = [
    'BEGIN:VEVENT',
    `UID:${ev.uid}`,
    `DTSTAMP:${basicUtc(Date.now())}`,
    `DTSTART:${basicUtc(ev.startMs)}`,
    `DTEND:${basicUtc(ev.endMs)}`,
    `SUMMARY:${escapeIcs(ev.title)}`,
  ];
  if (ev.location) lines.push(`LOCATION:${escapeIcs(ev.location)}`);
  if (ev.description) lines.push(`DESCRIPTION:${escapeIcs(ev.description)}`);
  lines.push('END:VEVENT');
  return lines.map(foldLine).join('\r\n');
}

function parseDateValue(value, params) {
  const v = String(value || '').trim();
  const m = v.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/);
  if (!m) return null;
  const [, y, mo, d, h, mi, s, z] = m;
  if (h === undefined) {
    return new Date(Number(y), Number(mo) - 1, Number(d)).getTime();
  }
  if (z) {
    return Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
  }
  // TZID / floating values are treated as this machine's local time
  return new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)).getTime();
}

export function parseIcs(text, calendarName) {
  const unfolded = String(text).replace(/\r\n[ \t]/g, '').replace(/\n[ \t]/g, '');
  const lines = unfolded.split(/\r?\n/);
  const events = [];
  let cur = null;
  for (const line of lines) {
    if (line === 'BEGIN:VEVENT') { cur = {}; continue; }
    if (line === 'END:VEVENT') {
      if (cur) {
        const startMs = cur.startMs;
        const endMs = cur.endMs ?? (startMs !== undefined ? startMs + 3600000 : undefined);
        if (startMs !== undefined && endMs > startMs) {
          events.push({
            uid: cur.uid || null,
            title: unescapeIcs(cur.summary || '(untitled)'),
            location: unescapeIcs(cur.location || ''),
            startMs,
            endMs,
            calendar: calendarName,
          });
        }
      }
      cur = null;
      continue;
    }
    if (!cur) continue;
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const keyRaw = line.slice(0, idx);
    const key = keyRaw.split(';')[0].toUpperCase();
    const params = keyRaw.slice(key.length);
    const value = line.slice(idx + 1);
    if (key === 'UID') cur.uid = value.trim();
    else if (key === 'SUMMARY') cur.summary = value;
    else if (key === 'LOCATION') cur.location = value;
    else if (key === 'DTSTART') cur.startMs = parseDateValue(value, params) ?? undefined;
    else if (key === 'DTEND') cur.endMs = parseDateValue(value, params) ?? undefined;
  }
  return events;
}

function readAllEvents(allowedDir) {
  const dir = resolveSafePath(allowedDir, CAL_DIR);
  if (!fs.existsSync(dir)) return { events: [], files: [], skipped: 0 };
  const files = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.ics'));
  const events = [];
  let skipped = 0;
  for (const f of files) {
    try {
      events.push(...parseIcs(fs.readFileSync(path.join(dir, f), 'utf8'), f));
    } catch {
      skipped += 1;
    }
  }
  events.sort((a, b) => a.startMs - b.startMs);
  return { events, files, skipped };
}

function fmtLocal(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmtTime(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function runCalendarTool({ allowedDir, tool, input = {} }) {
  if (!isCalendarTool(tool)) throw new CalendarToolError(`Unknown calendar tool: ${tool}`, 'UNKNOWN_TOOL');

  if (tool === 'cal.add') {
    const ev = validatedAdd(input);
    const fileAbs = resolveSafePath(allowedDir, path.join(CAL_DIR, CAL_FILE));
    const dirAbs = path.dirname(fileAbs);
    fs.mkdirSync(dirAbs, { recursive: true });

    if (fs.existsSync(fileAbs)) {
      const existing = fs.readFileSync(fileAbs, 'utf8');
      if (!/END:VCALENDAR/.test(existing)) {
        throw new CalendarToolError('tyler.ics is corrupt (missing END:VCALENDAR) — fix it by hand, nothing was written', 'CALENDAR_CORRUPT');
      }
    }

    const { events } = readAllEvents(allowedDir);
    const overlaps = events
      .filter((e) => e.startMs < ev.endMs && e.endMs > ev.startMs)
      .map((e) => ({ title: e.title, start: fmtLocal(e.startMs), end: fmtLocal(e.endMs), calendar: e.calendar }));

    const uid = `t8h-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@tyler-tower`;
    const block = buildVevent({ ...ev, uid });
    let content;
    if (fs.existsSync(fileAbs)) {
      const existing = fs.readFileSync(fileAbs, 'utf8').replace(/\r?\n?END:VCALENDAR\s*$/, '');
      content = `${existing.endsWith('\r\n') ? existing : existing + '\r\n'}${block}\r\nEND:VCALENDAR\r\n`;
    } else {
      content = [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//Tyler Tower//Phase 8H//EN',
        'CALSCALE:GREGORIAN',
        block,
        'END:VCALENDAR',
        '',
      ].join('\r\n');
    }
    fs.writeFileSync(fileAbs, content, 'utf8');

    const when = `${fmtLocal(ev.startMs)}–${fmtTime(ev.endMs)}`;
    const warn = overlaps.length ? ` · ⚠ overlaps ${overlaps.length} event(s)` : '';
    return {
      status: 'ok',
      result: `${ev.title} · ${when}${warn} · local .ics only (Google sync BLOCKED)`,
      data: {
        uid,
        path: path.relative(allowedDir, fileAbs),
        start: new Date(ev.startMs).toISOString(),
        end: new Date(ev.endMs).toISOString(),
        overlaps,
      },
    };
  }

  if (tool === 'cal.list') {
    const days = input?.days === undefined ? 7 : Number(input.days);
    if (!Number.isInteger(days) || days < 1 || days > 365) {
      throw new CalendarToolError('days must be an integer between 1 and 365', 'INVALID_INPUT');
    }
    const { events, files, skipped } = readAllEvents(allowedDir);
    const nowMs = Date.now();
    const until = nowMs + days * 86400000;
    const soon = events.filter((e) => e.endMs >= nowMs && e.startMs <= until);
    const skipNote = skipped ? ` · ${skipped} unreadable file(s) skipped` : '';
    return {
      status: 'ok',
      result: `${soon.length} event(s) in next ${days} day(s) from ${files.length} local .ics file(s)${skipNote} — Google sync BLOCKED`,
      data: {
        events: soon.map((e) => ({
          title: e.title,
          start: new Date(e.startMs).toISOString(),
          end: new Date(e.endMs).toISOString(),
          location: e.location || null,
          calendar: e.calendar,
        })),
        files,
      },
    };
  }

  // cal.free
  const { day, minMinutes } = validatedFree(input);
  const dayStart = day.getTime();
  const dayEnd = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1).getTime();
  const winStart = new Date(day.getFullYear(), day.getMonth(), day.getDate(), DEFAULT_WINDOW_START_HOUR).getTime();
  const winEnd = new Date(day.getFullYear(), day.getMonth(), day.getDate(), DEFAULT_WINDOW_END_HOUR).getTime();

  const { events, files } = readAllEvents(allowedDir);
  const busy = events
    .filter((e) => e.startMs < dayEnd && e.endMs > dayStart)
    .map((e) => [Math.max(e.startMs, dayStart), Math.min(e.endMs, dayEnd)])
    .sort((a, b) => a[0] - b[0]);

  const slots = [];
  let cursor = winStart;
  for (const [bs, be] of busy) {
    if (be <= winStart || bs >= winEnd) continue;
    if (bs > cursor) {
      const gapEnd = Math.min(bs, winEnd);
      if (gapEnd - cursor >= minMinutes * 60000) slots.push({ start: fmtTime(cursor), end: fmtTime(gapEnd) });
    }
    cursor = Math.max(cursor, be);
  }
  if (winEnd > cursor && winEnd - cursor >= minMinutes * 60000) {
    slots.push({ start: fmtTime(cursor), end: fmtTime(winEnd) });
  }

  const dayLabel = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
  const pad = (n) => String(n).padStart(2, '0');
  return {
    status: 'ok',
    result: `${slots.length} free slot(s) ≥${minMinutes}m on ${dayLabel} between ${pad(DEFAULT_WINDOW_START_HOUR)}:00 and ${pad(DEFAULT_WINDOW_END_HOUR)}:00 · ${busy.length} busy from ${files.length} local .ics file(s)`,
    data: { day: dayLabel, minMinutes, window: { start: `${pad(DEFAULT_WINDOW_START_HOUR)}:00`, end: `${pad(DEFAULT_WINDOW_END_HOUR)}:00` }, slots, busyCount: busy.length },
  };
}

// Tyler Tower v2 — Phase 8H Verification Suite (local calendar + mail drafts)
// Proves: cal.add writes a real VEVENT [W] and warns on overlap; cal.list/cal.free read the
// local .ics truth [R]; mail.draft writes one .eml draft [W] — nothing is sent — and
// mail.outbox lists it. Google inbox/send remain BLOCKED and are never faked.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createV2Api } from './api.mjs';
import { loadV2Config } from './config.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tyler-v2-p8h-'));
const workDir = path.join(tmpDir, 'work');
fs.mkdirSync(workDir, { recursive: true });
const dbPath = path.join(tmpDir, 'phase8h.db');
const cfg = loadV2Config({ dbPath, dataDir: tmpDir, allowedWorkDir: workDir });
const api = createV2Api({ cfg, dbPath, dataDir: tmpDir });

const readBody = (req) => new Promise((resolve, reject) => {
  let s = '';
  req.on('data', (d) => { s += d; });
  req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch (e) { reject(e); } });
});

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (await api.handleRequest(req, res, url, readBody)) return;
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end('{}');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const baseUrl = `http://127.0.0.1:${server.address().port}`;

async function post(p, body) {
  const res = await fetch(baseUrl + p, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { code: res.status, json: await res.json().catch(() => ({})) };
}
const run = (tool, input) => post('/api/v2/tools/run', { tool, input });
const decide = (id, decision) => post(`/api/v2/approvals/${encodeURIComponent(id)}/decide`, { decision });
const logCount = (tool, status = null) => api.db.prepare(
  `SELECT COUNT(*) AS n FROM action_logs WHERE tool = ?${status ? ' AND status = ?' : ''}`
).get(tool, ...(status ? [status] : [])).n;

// Fixed local window: today + 10 days, 10:00–11:00 local (then 10:30–11:30 overlap)
const day = new Date();
day.setDate(day.getDate() + 10);
const y = day.getFullYear();
const m = day.getMonth();
const d = day.getDate();
const dayLabel = `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
const at = (h, min) => new Date(y, m, d, h, min).toISOString();

const calFile = path.join(workDir, 'calendar', 'tyler.ics');
const outboxDir = path.join(workDir, 'outbox');

try {
  // cal.add [W] — validation at queue time
  let r = await run('cal.add', { start: at(10, 0), end: at(11, 0) });
  assert.equal(r.code, 400);
  assert.equal(r.json.code, 'INVALID_INPUT');
  r = await run('cal.add', { title: 'Backwards', start: at(11, 0), end: at(10, 0) });
  assert.equal(r.code, 400);
  r = await run('cal.add', { title: 'Bad start', start: 'not-a-date', end: at(11, 0) });
  assert.equal(r.code, 400);
  r = await run('cal.add', { title: 'Injected\nline', start: at(10, 0), end: at(11, 0) });
  assert.equal(r.code, 400);
  console.log('✓ guards: missing title, end≤start, bad start, control chars all refused (400)');

  // First event: queue 202 → approve → real VEVENT
  r = await run('cal.add', {
    title: 'Design review, phase 2',
    start: at(10, 0),
    end: at(11, 0),
    location: 'Desk; Studio',
    description: 'Bring the mockups',
  });
  assert.equal(r.code, 202, JSON.stringify(r.json));
  r = await decide(r.json.approvalId, 'approved');
  assert.equal(r.json.execution.status, 'ok', JSON.stringify(r.json.execution));
  assert.ok(fs.existsSync(calFile), 'tyler.ics missing');
  let ics = fs.readFileSync(calFile, 'utf8');
  assert.match(ics, /BEGIN:VCALENDAR/);
  assert.match(ics, /BEGIN:VEVENT/);
  assert.match(ics, /SUMMARY:Design review\\, phase 2/);
  assert.match(ics, /LOCATION:Desk\\; Studio/);
  assert.match(ics, /DTSTART:\d{8}T\d{6}Z/);
  assert.match(ics, /END:VCALENDAR/);
  assert.equal(logCount('cal.add', 'ok'), 1);
  console.log('✓ [W] cal.add approved → tyler.ics VEVENT with escaped summary/location, UTC DTSTART');

  // Overlap warning on the second event
  r = await run('cal.add', { title: 'Standup', start: at(10, 30), end: at(11, 30) });
  assert.equal(r.code, 202);
  r = await decide(r.json.approvalId, 'approved');
  assert.equal(r.json.execution.status, 'ok');
  assert.match(r.json.execution.result, /overlaps 1 event/);
  assert.equal((fs.readFileSync(calFile, 'utf8').match(/BEGIN:VEVENT/g) || []).length, 2);
  console.log('✓ overlap: second event written and flagged (1 overlapping event)');

  // cal.list [R]
  r = await run('cal.list', { days: 30 });
  assert.equal(r.code, 200, JSON.stringify(r.json));
  assert.equal(r.json.events.length, 2);
  assert.equal(r.json.events[0].title, 'Design review, phase 2');
  assert.equal(r.json.events[1].title, 'Standup');
  assert.equal(r.json.events[0].calendar, 'tyler.ics');
  assert.ok(r.json.files.includes('tyler.ics'));
  assert.equal(logCount('cal.list', 'ok'), 1);
  console.log('✓ [R] cal.list reads both events in order from the local .ics');

  // cal.free [R] — 10:00–11:30 busy → 09:00–10:00 and 11:30–19:00 free
  r = await run('cal.free', { day: dayLabel, minMinutes: 30 });
  assert.equal(r.code, 200, JSON.stringify(r.json));
  assert.equal(r.json.busyCount, 2);
  assert.deepEqual(r.json.slots, [
    { start: '09:00', end: '10:00' },
    { start: '11:30', end: '19:00' },
  ]);
  r = await run('cal.free', { day: dayLabel, minMinutes: 240 });
  assert.equal(r.code, 200, JSON.stringify(r.json));
  assert.deepEqual(r.json.slots, [{ start: '11:30', end: '19:00' }]);
  r = await run('cal.free', { day: dayLabel, minMinutes: 500 });
  assert.equal(r.code, 400);
  console.log('✓ [R] cal.free: 4h ask keeps only the afternoon gap; out-of-range ask refused (400)');

  // mail.draft [W] — validation
  r = await run('mail.draft', { subject: 'x', body: 'y' });
  assert.equal(r.code, 400);
  r = await run('mail.draft', { to: 'nope', subject: 'x', body: 'y' });
  assert.equal(r.code, 400);
  assert.equal(r.json.code, 'INVALID_ADDRESS');
  r = await run('mail.draft', { to: 'owner@example.com', subject: 'a\r\nBcc: evil@x.co', body: 'y' });
  assert.equal(r.code, 400);
  r = await run('mail.draft', { to: 'owner@example.com', subject: 'no body' });
  assert.equal(r.code, 400);
  console.log('✓ guards: missing to, bad address, header injection, missing body refused (400)');

  // mail.draft [W] — queue 202 → approve → one .eml, nothing sent
  r = await run('mail.draft', {
    to: 'owner@example.com',
    cc: 'second@example.com',
    subject: 'Lunch idea',
    body: 'Hello,\n\nAre we still on for lunch on Friday?\n\n— Tyler',
  });
  assert.equal(r.code, 202, JSON.stringify(r.json));
  r = await decide(r.json.approvalId, 'approved');
  assert.equal(r.json.execution.status, 'ok', JSON.stringify(r.json.execution));
  assert.match(r.json.execution.result, /nothing was sent/);
  const emls = fs.readdirSync(outboxDir).filter((f) => f.endsWith('.eml'));
  assert.equal(emls.length, 1);
  const eml = fs.readFileSync(path.join(outboxDir, emls[0]), 'utf8');
  assert.match(eml, /^Date: /);
  assert.match(eml, /^To: owner@example\.com$/m);
  assert.match(eml, /^Cc: second@example\.com$/m);
  assert.match(eml, /^Subject: Lunch idea$/m);
  assert.match(eml, /Are we still on for lunch on Friday\?/);
  assert.equal(logCount('mail.draft', 'ok'), 1);
  console.log('✓ [W] mail.draft approved → outbox .eml with headers + body, DRAFT only');

  // mail.outbox [R]
  r = await run('mail.outbox', {});
  assert.equal(r.code, 200);
  assert.equal(r.json.drafts.length, 1);
  assert.equal(r.json.drafts[0].subject, 'Lunch idea');
  assert.match(r.json.log.result, /Gmail inbox BLOCKED/);
  console.log('✓ [R] mail.outbox lists the draft and repeats the Gmail BLOCKED status');

  // Deny writes nothing
  r = await run('mail.draft', { to: 'owner@example.com', subject: 'Never mind', body: 'x' });
  assert.equal(r.code, 202);
  r = await decide(r.json.approvalId, 'denied');
  assert.equal(r.json.execution.status, 'denied');
  assert.equal(fs.readdirSync(outboxDir).filter((f) => f.endsWith('.eml')).length, 1);
  console.log('✓ deny: no second .eml written');

  // Corrupt tyler.ics is refused, never overwritten
  const good = fs.readFileSync(calFile, 'utf8');
  fs.writeFileSync(calFile, 'BEGIN:VCALENDAR\r\n', 'utf8');
  r = await run('cal.add', { title: 'Into the void', start: at(15, 0), end: at(16, 0) });
  assert.equal(r.code, 202);
  r = await decide(r.json.approvalId, 'approved');
  assert.equal(r.json.execution.status, 'error');
  assert.match(r.json.execution.result, /corrupt/);
  assert.equal(fs.readFileSync(calFile, 'utf8'), 'BEGIN:VCALENDAR\r\n');
  fs.writeFileSync(calFile, good, 'utf8');
  console.log('✓ corrupt tyler.ics: add refused with reason, file untouched');

  // Registry now lists 45 tools
  r = await run('mail.send', {});
  assert.equal(r.code, 400);
  assert.match(r.json.error, /Unknown tool/);
  assert.equal(r.json.tools.length, 45);
  console.log('✓ registry: 45 tools (10 file + 8 shell/git/gh + 2 browser + 3 research + 5 schedule + 6 planning + 3 calendar + 2 mail + 5 errands + 1 google)');

  const logs = await fetch(`${baseUrl}/api/v2/logs`).then((res) => res.json());
  const seen = new Set(logs.logs.map((l) => l.tool));
  for (const t of ['cal.add', 'cal.list', 'cal.free', 'mail.draft', 'mail.outbox']) {
    assert.ok(seen.has(t), `action_logs missing ${t}`);
  }
  console.log(`✓ logs: ${logs.logs.length} rows cover calendar + mail tools`);

  console.log('\nPhase 8H complete: local calendar and mail drafts, Google marked BLOCKED.');
} finally {
  server.close();
  api.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

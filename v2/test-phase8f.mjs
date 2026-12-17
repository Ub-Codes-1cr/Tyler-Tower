// Tyler Tower v2 — Phase 8F Verification Suite (scheduler, reminders, watchers)
// Proves: reminders are created through Approvals [W], fire once/advance when due
// (tickScheduler with a fixed clock + fake notifier), and page watches detect real
// text changes on a live local page and log reminder.fire / watch.check / watch.change.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createV2Api } from './api.mjs';
import { loadV2Config } from './config.mjs';
import { tickScheduler } from './scheduler.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tyler-v2-p8f-'));
const workDir = path.join(tmpDir, 'work');
const dbPath = path.join(tmpDir, 'phase8f.db');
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

let fixtureBody = '<html><head><title>Watch</title></head><body><h1>Watch One</h1><p>alpha version</p></body></html>';
const fixture = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(fixtureBody);
});
await new Promise((r) => fixture.listen(0, '127.0.0.1', r));
const fixtureUrl = `http://127.0.0.1:${fixture.address().port}/`;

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
const stateNow = async () => (await fetch(`${baseUrl}/api/v2/state`).then((r) => r.json()));
const reminderRow = (id) => api.db.prepare('SELECT * FROM reminders WHERE id = ?').get(id);
const watchRow = (id) => api.db.prepare('SELECT * FROM watches WHERE id = ?').get(id);

const notes = [];
const notify = (n) => notes.push(n);

try {
  // remind.create [W]: validation at queue time
  let r = await run('remind.create', { title: 'past', at: new Date(Date.now() - 300000).toISOString() });
  assert.equal(r.code, 400);
  assert.equal(r.json.code, 'INVALID_INPUT');
  r = await run('remind.create', { title: 'bad repeat', at: new Date(Date.now() + 60000).toISOString(), repeat: 'hourly' });
  assert.equal(r.code, 400);
  console.log('✓ guard: past reminder time and bad repeat refused at queue (400)');

  // Once reminder: queue 202 -> approve -> fires once
  const onceDue = new Date(Date.now() + 60000).toISOString();
  r = await run('remind.create', { title: 'stand up and stretch', at: onceDue });
  assert.equal(r.code, 202, JSON.stringify(r.json));
  const onceId = r.json.approvalId;
  r = await decide(onceId, 'approved');
  assert.equal(r.json.execution.status, 'ok', JSON.stringify(r.json.execution));
  const rem1 = api.db.prepare("SELECT * FROM reminders WHERE title = 'stand up and stretch'").get();
  assert.equal(rem1.status, 'active');
  assert.equal(rem1.repeat, 'once');
  console.log('✓ [W] remind.create approved → reminders row active (once)');

  let st = await stateNow();
  assert.ok(Array.isArray(st.reminders) && st.reminders.some((x) => x.id === rem1.id));
  assert.ok(Array.isArray(st.watches));

  const after = new Date(Date.now() + 120000);
  let tick = await tickScheduler({ db: api.db, now: after, notify });
  assert.ok(tick.fired.includes(rem1.id));
  assert.equal(reminderRow(rem1.id).status, 'done');
  assert.equal(logCount('reminder.fire', 'ok'), 1);
  assert.equal(notes.length, 1);
  assert.match(notes[0].body, /stretch/);
  console.log('✓ tick: once reminder fired, marked done, logged reminder.fire, notifier called');

  // Firing again does nothing
  tick = await tickScheduler({ db: api.db, now: new Date(after.getTime() + 60000), notify });
  assert.ok(!tick.fired.includes(rem1.id));
  assert.equal(logCount('reminder.fire', 'ok'), 1);
  console.log('✓ tick: a done reminder never fires twice');

  // Daily reminder advances instead of completing
  r = await run('remind.create', { title: 'daily journal', at: new Date(Date.now() + 60000).toISOString(), repeat: 'daily' });
  r = await decide(r.json.approvalId, 'approved');
  assert.equal(r.json.execution.status, 'ok');
  const daily = api.db.prepare("SELECT * FROM reminders WHERE title = 'daily journal'").get();
  tick = await tickScheduler({ db: api.db, now: after, notify });
  assert.ok(tick.fired.includes(daily.id));
  const dailyAfter = reminderRow(daily.id);
  assert.equal(dailyAfter.status, 'active');
  assert.ok(new Date(dailyAfter.due_at).getTime() > after.getTime());
  assert.ok(Math.abs(new Date(dailyAfter.due_at).getTime() - (new Date(daily.due_at).getTime() + 86400000)) < 1000);
  console.log('✓ tick: daily reminder fired and advanced ~24h, still active');

  // remind.list [R]
  r = await run('remind.list', {});
  assert.equal(r.code, 200);
  assert.ok(r.json.reminders.some((x) => x.title === 'daily journal'));

  // watch.create [W] on a live local page
  r = await run('watch.create', { url: 'file:///C:/x', label: 'bad' });
  assert.equal(r.code, 400);
  r = await run('watch.create', { url: fixtureUrl, label: 'Fixture page' });
  assert.equal(r.code, 202, JSON.stringify(r.json));
  const watchAppr = r.json.approvalId;
  r = await decide(watchAppr, 'approved');
  assert.equal(r.json.execution.status, 'ok', JSON.stringify(r.json.execution));
  const watch = api.db.prepare("SELECT * FROM watches WHERE url = ?").get(fixtureUrl);
  assert.equal(watch.status, 'active');
  assert.equal(watch.last_hash, '');
  assert.equal(logCount('watch.check', 'ok'), 0);
  console.log('✓ [W] watch.create approved → active watch, baseline pending');

  // First check sets the baseline and logs watch.check
  const noChangeLogs = logCount('watch.change');
  tick = await tickScheduler({ db: api.db, now: new Date(Date.now() + 600000), notify });
  assert.ok(watchRow(watch.id).last_hash, 'baseline hash missing after first check');
  assert.equal(logCount('watch.check', 'ok'), 1);
  assert.equal(logCount('watch.change'), noChangeLogs);
  assert.ok(!tick.changes.includes(watch.id));
  console.log('✓ tick: first check logged watch.check baseline, no change reported');

  // Same page again: still no change log
  tick = await tickScheduler({ db: api.db, now: new Date(Date.now() + 900000), notify });
  assert.equal(logCount('watch.check', 'ok'), 1);
  assert.equal(logCount('watch.change'), noChangeLogs);

  // Page changes: watch.change + notifier
  fixtureBody = '<html><head><title>Watch</title></head><body><h1>Watch One</h1><p>beta version</p></body></html>';
  tick = await tickScheduler({ db: api.db, now: new Date(Date.now() + 1200000), notify });
  assert.ok(tick.changes.includes(watch.id));
  assert.equal(logCount('watch.change', 'ok'), 1);
  assert.ok(watchRow(watch.id).last_changed_at);
  assert.match(notes[notes.length - 1].body, /Fixture page changed/);
  console.log('✓ tick: real page change detected, logged watch.change, notifier called');

  // watch.list [R]
  r = await run('watch.list', {});
  assert.equal(r.code, 200);
  assert.ok(r.json.watches.some((w) => w.id === watch.id && w.status === 'active'));

  // watch.stop [W]
  r = await run('watch.stop', { id: watch.id });
  assert.equal(r.code, 202);
  r = await decide(r.json.approvalId, 'approved');
  assert.equal(r.json.execution.status, 'ok');
  assert.equal(watchRow(watch.id).status, 'stopped');
  const checkedBefore = watchRow(watch.id).last_checked_at;
  tick = await tickScheduler({ db: api.db, now: new Date(Date.now() + 3600000), notify });
  assert.ok(!tick.changes.includes(watch.id));
  assert.equal(watchRow(watch.id).last_checked_at, checkedBefore);
  console.log('✓ [W] watch.stop approved → stopped watch is never checked again');

  // Registry now lists 45 tools
  r = await run('watch.pause', {});
  assert.equal(r.code, 400);
  assert.match(r.json.error, /Unknown tool/);
  assert.equal(r.json.tools.length, 45);
  console.log('✓ registry: 45 tools (10 file + 8 shell/git/gh + 2 browser + 3 research + 5 schedule + 6 planning + 3 calendar + 2 mail + 5 errands + 1 google)');

  const logs = await fetch(`${baseUrl}/api/v2/logs`).then((res) => res.json());
  const toolsSeen = new Set(logs.logs.map((l) => l.tool));
  for (const t of ['remind.create', 'remind.list', 'watch.create', 'watch.list', 'watch.stop', 'reminder.fire', 'watch.check', 'watch.change']) {
    assert.ok(toolsSeen.has(t), `action_logs missing ${t}`);
  }
  console.log(`✓ logs: ${logs.logs.length} rows cover reminders, watches and their fires`);

  console.log('\nPhase 8F complete: reminders + page watches verified with a fixed clock.');
} finally {
  server.close();
  fixture.close();
  api.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

// Tyler Tower v2 — Phase 8G Verification Suite (content + planning)
// Proves: plan.next/plan.week read the real queue + SQLite history [R], and every
// draft.* is a [W] approval that writes exactly one labelled scaffold into work/drafts/.
// Drafts only — nothing is ever sent.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createV2Api } from './api.mjs';
import { loadV2Config } from './config.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tyler-v2-p8g-'));
const workDir = path.join(tmpDir, 'work');
fs.mkdirSync(workDir, { recursive: true });
const dbPath = path.join(tmpDir, 'phase8g.db');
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

const iso = (msFromNow) => new Date(Date.now() + msFromNow).toISOString();
const ins = api.db.prepare(`
  INSERT INTO tasks (id, title, description, source_list, division, state, priority, estimated_minutes, deadline, created_at, finished_at)
  VALUES (?, ?, '', 'phase8g-seed', ?, ?, ?, ?, ?, ?, ?)
`);
ins.run('g-deadline', 'Send invoice batch', 'fin', 'queued', 80, 60, iso(10 * 3600000), iso(-86400000), null);
ins.run('g-quick', 'Reply to client email', 'emails', 'queued', 50, 15, null, iso(-86400000), null);
ins.run('g-doing', 'Draft landing copy', 'marketing', 'in_progress', 40, 90, null, iso(-86400000), null);
ins.run('g-done1', 'Ship weekly report', 'ops', 'done', 50, 30, null, iso(-5 * 86400000), iso(-2 * 86400000));
ins.run('g-done2', 'Fix billing page', 'delivery', 'done', 50, 30, null, iso(-12 * 86400000), iso(-86400000));
ins.run('g-done-old', 'Old shipped thing', 'sales', 'done', 50, 30, null, iso(-20 * 86400000), iso(-10 * 86400000));
ins.run('g-failed', 'Broken import', 'ops', 'failed', 50, 30, null, iso(-3 * 86400000), iso(-86400000));

try {
  // plan.week [R] — 2 done in last 7 days, 1 failed, 2 open
  let r = await run('plan.week', {});
  assert.equal(r.code, 200, JSON.stringify(r.json));
  assert.equal(r.json.doneCount, 2);
  assert.equal(r.json.failedCount, 1);
  assert.equal(r.json.queuedCount, 3);
  assert.equal(r.json.pendingApprovals, 0);
  assert.equal(r.json.shipped.length, 2);
  assert.ok(r.json.shipped.some((t) => t.id === 'g-done1'));
  assert.ok(!r.json.shipped.some((t) => t.id === 'g-done-old'));
  assert.equal(logCount('plan.week', 'ok'), 1);
  console.log('✓ plan.week: real 7-day window counts (2 done / 1 failed / 3 open), old task excluded');

  // plan.next [R] — deadline task leaps the queue
  r = await run('plan.next', {});
  assert.equal(r.code, 200, JSON.stringify(r.json));
  assert.equal(r.json.task.id, 'g-deadline');
  assert.equal(r.json.task.tier, 'CRITICAL_DEADLINE');
  assert.ok(r.json.also.some((t) => t.id === 'g-quick'));
  assert.equal(logCount('plan.next', 'ok'), 1);
  console.log('✓ plan.next: picks the real deadline task first (CRITICAL_DEADLINE)');

  // draft.linkedin [W] — validation before Approvals
  r = await run('draft.linkedin', {});
  assert.equal(r.code, 400);
  assert.equal(r.json.code, 'INVALID_INPUT');
  r = await run('draft.linkedin', { topic: 'Escape', path: '../escape.md' });
  assert.equal(r.code, 403);
  console.log('✓ guards: missing topic 400, outside-folder path 403 (nothing queued)');

  // draft.linkedin [W] — queue 202 → approve → one labelled scaffold file
  r = await run('draft.linkedin', { topic: 'Launch week', notes: 'keep it dry' });
  assert.equal(r.code, 202, JSON.stringify(r.json));
  const apprId = r.json.approvalId;
  const pending = api.db.prepare('SELECT * FROM pending_tool_calls WHERE approval_id = ?').get(apprId);
  assert.equal(pending.tool, 'draft.linkedin');
  assert.match(JSON.parse(pending.input_json).topic, /Launch week/);
  r = await decide(apprId, 'approved');
  assert.equal(r.json.execution.status, 'ok', JSON.stringify(r.json.execution));
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const liFile = path.join(workDir, 'drafts', `linkedin-launch-week-${stamp}.md`);
  assert.ok(fs.existsSync(liFile), 'draft file missing');
  const liBody = fs.readFileSync(liFile, 'utf8');
  assert.match(liBody, /# linkedin draft — Launch week/);
  assert.match(liBody, /Status: DRAFT/);
  assert.match(liBody, /Nothing was sent/);
  assert.match(liBody, /keep it dry/);
  assert.match(liBody, /next task "Send invoice batch"/);
  const exec = api.db.prepare('SELECT status FROM pending_tool_calls WHERE approval_id = ?').get(apprId);
  assert.equal(exec.status, 'executed');
  assert.equal(logCount('draft.linkedin', 'ok'), 1);
  console.log('✓ [W] draft.linkedin approved → work/drafts/ linkedin scaffold with DRAFT banner + Tower context');

  // Re-deciding a spent approval executes nothing
  r = await decide(apprId, 'approved');
  assert.equal(r.json.execution, null);
  assert.equal(logCount('draft.linkedin', 'ok'), 1);
  console.log('✓ re-decide: spent approval runs no second draft');

  // Deny writes nothing
  r = await run('draft.reel', { topic: 'Denied reel' });
  assert.equal(r.code, 202);
  r = await decide(r.json.approvalId, 'denied');
  assert.equal(r.json.execution.status, 'denied');
  const reelDir = path.join(workDir, 'drafts');
  const reelFiles = fs.existsSync(reelDir) ? fs.readdirSync(reelDir).filter((f) => f.startsWith('reel-')) : [];
  assert.deepEqual(reelFiles, []);
  console.log('✓ deny: no reel file written');

  // Explicit path within the folder is honoured
  r = await run('draft.reply', { topic: 'Angry client', path: 'drafts/custom-reply.md' });
  assert.equal(r.code, 202);
  r = await decide(r.json.approvalId, 'approved');
  assert.equal(r.json.execution.status, 'ok');
  const replyFile = path.join(workDir, 'drafts', 'custom-reply.md');
  assert.ok(fs.existsSync(replyFile));
  const replyBody = fs.readFileSync(replyFile, 'utf8');
  assert.match(replyBody, /# reply draft — Angry client/);
  assert.match(replyBody, /## Variants/);
  console.log('✓ draft.reply honours an explicit in-folder path (drafts/custom-reply.md)');

  // Registry now lists 45 tools
  r = await run('draft.podcast', { topic: 'x' });
  assert.equal(r.code, 400);
  assert.match(r.json.error, /Unknown tool/);
  assert.equal(r.json.tools.length, 45);
  console.log('✓ registry: 45 tools (10 file + 8 shell/git/gh + 2 browser + 3 research + 5 schedule + 6 planning + 3 calendar + 2 mail + 5 errands + 1 google)');

  const logs = await fetch(`${baseUrl}/api/v2/logs`).then((res) => res.json());
  const seen = new Set(logs.logs.map((l) => l.tool));
  for (const t of ['plan.next', 'plan.week', 'draft.linkedin', 'draft.reel', 'draft.reply']) {
    assert.ok(seen.has(t), `action_logs missing ${t}`);
  }
  console.log(`✓ logs: ${logs.logs.length} rows cover every planning + draft tool`);

  console.log('\nPhase 8G complete: planning reads the real queue, drafts are approved scaffolds.');
} finally {
  server.close();
  api.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

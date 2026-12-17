// Tyler Tower v2 — Phase 8C Verification Suite (shell, git, gh)
// Proves: shell.exec is [X] and queues into Approvals (never runs unapproved);
// destructive verbs and outside-folder cwd are refused at queue time;
// git.status/log/diff and gh.prList/issueList are [R] (run immediately, logged).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createV2Api } from './api.mjs';
import { loadV2Config } from './config.mjs';
import { assertCommandAllowed, ShellToolError } from './shell-tools.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tyler-v2-p8c-'));
const workDir = path.join(tmpDir, 'work');
const dbPath = path.join(tmpDir, 'phase8c.db');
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
const lastLog = () => api.db.prepare('SELECT * FROM action_logs ORDER BY id DESC LIMIT 1').get();
const pendingRow = (id) => api.db.prepare('SELECT * FROM pending_tool_calls WHERE approval_id = ?').get(id);
const approvalCount = () => api.db.prepare('SELECT COUNT(*) AS n FROM approvals').get().n;

try {
  // Denylist sanity straight from the module
  assert.throws(() => assertCommandAllowed('rm -rf .'), (err) => err.code === 'DESTRUCTIVE_COMMAND_REFUSED');
  assert.throws(() => assertCommandAllowed('git reset --hard HEAD'), ShellToolError);
  assert.throws(() => assertCommandAllowed(''), (err) => err.code === 'INVALID_INPUT');
  assert.equal(assertCommandAllowed('echo safe'), 'echo safe');
  console.log('✓ denylist: rm -rf / git reset --hard refused; empty command refused; echo allowed');

  // shell.exec [X]: missing command refused at queue time (400, no approval)
  let r = await run('shell.exec', {});
  assert.equal(r.code, 400);
  assert.equal(r.json.code, 'INVALID_INPUT');
  assert.equal(approvalCount(), 0);
  console.log('✓ [X] shell.exec with no command refused (400, no approval row)');

  // Destructive command refused before Approvals
  r = await run('shell.exec', { command: 'rm -rf work' });
  assert.equal(r.code, 403);
  assert.equal(r.json.code, 'DESTRUCTIVE_COMMAND_REFUSED');
  assert.equal(approvalCount(), 0);
  assert.equal(lastLog().status, 'refused');
  console.log('✓ [X] destructive command refused at queue time (403, logged refused)');

  // Outside-folder cwd refused before Approvals
  r = await run('shell.exec', { command: 'echo hi', cwd: '..' });
  assert.equal(r.code, 403);
  assert.equal(r.json.code, 'OUTSIDE_ALLOWED_FOLDER');
  assert.equal(approvalCount(), 0);
  console.log('✓ [X] cwd ".." refused at queue time (403, no approval row)');

  // shell.exec queues and does NOT run unapproved
  const marker = `phase8c-marker-${Date.now()}.txt`;
  r = await run('shell.exec', { command: `echo phase8c-ok` });
  assert.equal(r.code, 202);
  assert.equal(r.json.pendingApproval, true);
  const execId = r.json.approvalId;
  assert.equal(pendingRow(execId).status, 'pending');
  assert.equal(pendingRow(execId).approval_level, 'X');
  assert.equal(lastLog().status, 'pending_approval');
  console.log('✓ [X] shell.exec queued (202), pending_tool_calls row level X');

  // Approve once -> executes in work/ exactly once
  r = await decide(execId, 'approved');
  assert.equal(r.code, 200);
  assert.equal(r.json.execution.status, 'ok');
  assert.match(r.json.execution.result, /exit 0/);
  const execLog = lastLog();
  assert.equal(execLog.tool, 'shell.exec');
  assert.equal(execLog.status, 'ok');
  assert.equal(pendingRow(execId).status, 'executed');

  r = await decide(execId, 'approved');
  assert.equal(r.json.execution, null);
  console.log('✓ [X] approve executes once; re-decide is a no-op');

  // cwd is pinned to the allowed work folder: a file written by shell lands inside work/
  r = await run('shell.exec', { command: `echo data > ${marker}` });
  assert.equal(r.code, 202);
  r = await decide(r.json.approvalId, 'approved');
  assert.equal(r.json.execution.status, 'ok');
  assert.equal(fs.existsSync(path.join(workDir, marker)), true);
  console.log('✓ [X] shell.exec cwd is the allowed work folder (file created inside work/)');

  // Deny executes nothing
  r = await run('shell.exec', { command: 'echo never' });
  const denyId = r.json.approvalId;
  r = await decide(denyId, 'denied');
  assert.equal(r.json.execution.status, 'denied');
  assert.equal(pendingRow(denyId).status, 'denied');
  assert.equal(lastLog().status, 'denied');
  console.log('✓ [X] denied shell.exec executes nothing; rows marked denied');

  // [R] git tools run immediately
  r = await run('git.status', {});
  assert.equal(r.code, 200);
  assert.equal(r.json.status, 'ok');
  assert.match(r.json.stdout, /^##\s/m);
  assert.equal(lastLog().tool, 'git.status');

  r = await run('git.log', { limit: 3 });
  assert.equal(r.code, 200);
  assert.ok(Array.isArray(r.json.commits));
  assert.ok(r.json.commits.length >= 1 && r.json.commits.length <= 3);

  r = await run('git.diff', {});
  assert.equal(r.code, 200);
  assert.equal(r.json.status, 'ok');
  console.log('✓ [R] git.status / git.log / git.diff ran immediately (logged)');

  // [R] gh tools run immediately unless gh is unavailable (both are logged either way)
  const ghResults = {};
  for (const tool of ['gh.prList', 'gh.issueList']) {
    r = await run(tool, {});
    assert.ok([200, 400, 503].includes(r.code), `${tool} unexpected HTTP ${r.code}`);
    ghResults[tool] = { code: r.code, status: r.json.status, items: r.json.items?.length };
    assert.equal(lastLog().tool, tool);
  }
  console.log(`✓ [R] gh tools: ${JSON.stringify(ghResults)}`);

  // Unknown tool still rejected against the combined registry
  r = await run('shell.sudo', {});
  assert.equal(r.code, 400);
  assert.match(r.json.error, /Unknown tool/);
  assert.equal(r.json.tools.length, 45);
  console.log('✓ registry: file + shell/git/gh + browser + research + schedule tools listed; unknown rejected');

  // Logs cover all six Phase 8C tools and the key statuses
  const logs = await fetch(`${baseUrl}/api/v2/logs`).then((res) => res.json());
  const toolsSeen = new Set(logs.logs.map((l) => l.tool));
  for (const t of ['shell.exec', 'git.status', 'git.log', 'git.diff', 'gh.prList', 'gh.issueList']) {
    assert.ok(toolsSeen.has(t), `action_logs missing ${t}`);
  }
  const statuses = new Set(logs.logs.map((l) => l.status));
  for (const s of ['ok', 'refused', 'pending_approval', 'denied']) {
    assert.ok(statuses.has(s), `action_logs missing status ${s}`);
  }
  console.log(`✓ logs: ${logs.logs.length} rows cover all 6 tools and statuses ok/refused/pending_approval/denied`);

  console.log('\nPhase 8C complete: shell.exec [X] + 5 read-only git/gh tools verified.');
} finally {
  server.close();
  api.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

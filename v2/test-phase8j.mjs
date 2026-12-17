// Tyler Tower v2 — Phase 8J Verification Suite (git write + google status)
// Proves: git.add/git.commit queue as [W] and only run on approve (hooks run, no --no-verify),
// repo scoping refuses anything outside ROOT/allowedWorkDir, google.status reads env-var
// presence only and keeps Gmail/Calendar BLOCKED when credentials are missing.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createV2Api } from './api.mjs';
import { loadV2Config } from './config.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tyler-v2-p8j-'));
const workDir = path.join(tmpDir, 'work');
fs.mkdirSync(workDir, { recursive: true });
const repoDir = path.join(workDir, 'proof-repo');
fs.mkdirSync(repoDir, { recursive: true });
const dbPath = path.join(tmpDir, 'phase8j.db');
const cfg = loadV2Config({ dbPath, dataDir: tmpDir, allowedWorkDir: workDir });
const api = createV2Api({ cfg, dbPath, dataDir: tmpDir });

function git(args) {
  const r = spawnSync('git', args, { encoding: 'utf8', windowsHide: true, timeout: 20000 });
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
  return String(r.stdout || '');
}

git(['init', repoDir]);
git(['-C', repoDir, 'config', 'user.email', 'phase8j@tyler-tower.test']);
git(['-C', repoDir, 'config', 'user.name', 'Phase 8J Test']);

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
const porcelain = () => git(['-C', repoDir, 'status', '--porcelain']).trim();

try {
  // Preflight refuses bad requests before they reach Approvals
  let r = await run('git.add', { repo: '../outside-repo', paths: ['x.txt'] });
  assert.equal(r.code, 400);
  assert.equal(r.json.code, 'OUTSIDE_ALLOWED_FOLDER');
  assert.match(r.json.error, /project root or inside the allowed folder/);
  r = await run('git.add', { repo: 'not-a-repo', paths: ['x.txt'] });
  assert.equal(r.code, 400);
  assert.equal(r.json.code, 'NOT_A_REPO');
  r = await run('git.add', { repo: 'proof-repo', paths: ['bad\u0001name'] });
  assert.equal(r.code, 400);
  r = await run('git.commit', { repo: 'proof-repo', message: 'line one\nline two' });
  assert.equal(r.code, 400);
  assert.match(r.json.error, /single line/);
  r = await run('git.commit', { repo: 'proof-repo', message: '' });
  assert.equal(r.code, 400);
  console.log('✓ guards: repo outside folder, not-a-repo, control-char path, newline/empty message refused (400, nothing queued)');

  // git.add [W]: queue → approve → staged
  fs.writeFileSync(path.join(repoDir, 'a.txt'), 'phase 8j proof\n', 'utf8');
  r = await run('git.add', { repo: 'proof-repo', paths: ['a.txt'] });
  assert.equal(r.code, 202, JSON.stringify(r.json));
  assert.match(r.json.log.result, /Queued in Approvals/);
  assert.equal(porcelain(), '?? a.txt');
  r = await decide(r.json.approvalId, 'approved');
  assert.equal(r.json.execution.status, 'ok', JSON.stringify(r.json.execution));
  assert.match(r.json.execution.result, /staged a\.txt · 1 path\(s\) staged in proof-repo/);
  assert.equal(porcelain(), 'A  a.txt');
  assert.equal(logCount('git.add', 'pending_approval'), 1);
  assert.equal(logCount('git.add', 'ok'), 1);
  console.log('✓ [W] git.add approved → a.txt staged in work/proof-repo (pending + ok logged)');

  // Deny runs nothing
  fs.writeFileSync(path.join(repoDir, 'b.txt'), 'denied\n', 'utf8');
  r = await run('git.add', { repo: 'proof-repo', paths: ['b.txt'] });
  assert.equal(r.code, 202);
  r = await decide(r.json.approvalId, 'denied');
  assert.equal(r.json.execution.status, 'denied');
  assert.equal(porcelain(), 'A  a.txt\n?? b.txt');
  assert.equal(logCount('git.add', 'denied'), 1);
  console.log('✓ deny: git.add never runs; b.txt stays untracked');

  // git.commit [W]: queue → approve → commit with message (hooks run)
  r = await run('git.commit', { repo: 'proof-repo', message: 'Phase 8J proof commit' });
  assert.equal(r.code, 202, JSON.stringify(r.json));
  r = await decide(r.json.approvalId, 'approved');
  assert.equal(r.json.execution.status, 'ok', JSON.stringify(r.json.execution));
  assert.match(r.json.execution.result, /committed in proof-repo · .*Phase 8J proof commit/);
  assert.equal(git(['-C', repoDir, 'log', '--format=%s', '-n', '1']).trim(), 'Phase 8J proof commit');
  assert.equal(porcelain(), '?? b.txt');
  assert.equal(logCount('git.commit', 'ok'), 1);
  console.log('✓ [W] git.commit approved → real commit in proof-repo ("Phase 8J proof commit")');

  // Nothing staged: git refuses honestly, no fake success
  r = await run('git.commit', { repo: 'proof-repo', message: 'Empty commit attempt' });
  assert.equal(r.code, 202);
  r = await decide(r.json.approvalId, 'approved');
  assert.equal(r.json.execution.status, 'error');
  assert.match(r.json.execution.result, /exit 1|nothing to commit|no changes added/i);
  console.log('✓ empty commit refused honestly (status error, nothing invented)');

  // google.status [R]: env-var presence only
  const savedEnv = Object.fromEntries(['TYLER_GOOGLE_CLIENT_ID', 'TYLER_GOOGLE_CLIENT_SECRET', 'TYLER_GOOGLE_REFRESH_TOKEN']
    .map((k) => [k, process.env[k]]));
  for (const k of Object.keys(savedEnv)) delete process.env[k];
  r = await run('google.status', {});
  assert.equal(r.code, 200, JSON.stringify(r.json));
  assert.equal(r.json.connected, false);
  assert.deepEqual(r.json.varsPresent, {
    TYLER_GOOGLE_CLIENT_ID: false,
    TYLER_GOOGLE_CLIENT_SECRET: false,
    TYLER_GOOGLE_REFRESH_TOKEN: false,
  });
  assert.match(r.json.log.result, /Google NOT connected/);
  assert.match(r.json.log.result, /BLOCKED/);
  assert.equal(logCount('google.status', 'ok'), 1);
  console.log('✓ [R] google.status: not connected, Gmail/Calendar BLOCKED, all three env vars false');

  for (const k of Object.keys(savedEnv)) process.env[k] = 'phase8j-dummy-value';
  r = await run('google.status', {});
  assert.equal(r.code, 200, JSON.stringify(r.json));
  assert.equal(r.json.connected, true);
  assert.match(r.json.log.result, /credentials present/);
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  console.log('✓ [R] google.status: presence detection flips to connected=true with dummy values (values never read)');

  // Registry now lists 45 tools
  r = await run('git.push', {});
  assert.equal(r.code, 400);
  assert.match(r.json.error, /Unknown tool/);
  assert.equal(r.json.tools.length, 45);
  console.log('✓ registry: 45 tools (… + 2 git write + 1 google status); git.push deliberately absent');

  const logs = await fetch(`${baseUrl}/api/v2/logs`).then((res) => res.json());
  const seen = new Set(logs.logs.map((l) => l.tool));
  for (const t of ['git.add', 'git.commit', 'google.status']) {
    assert.ok(seen.has(t), `action_logs missing ${t}`);
  }
  console.log(`✓ logs: ${logs.logs.length} rows cover git.add, git.commit, google.status`);

  console.log('\nPhase 8J complete: git staging/commits run only on approval; Google stays prepare-only.');
} finally {
  server.close();
  api.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

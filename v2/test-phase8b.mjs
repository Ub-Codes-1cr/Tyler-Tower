// Tyler Tower v2 — Phase 8B Verification Suite (File Tools 21–30)
// Proves: [R] tools run inside the allowed folder, outside paths are refused (403),
// [W]/[X] tools queue into Approvals and execute exactly once when approved, and
// every call lands in action_logs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createV2Api } from './api.mjs';
import { loadV2Config } from './config.mjs';
import { ensureAllowedWorkDir, resolveSafePath, FolderGuardError } from './folder-guard.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tyler-v2-p8b-'));
const workDir = path.join(tmpDir, 'work');
const dbPath = path.join(tmpDir, 'phase8b.db');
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

try {
  // Guard sanity straight from the module
  const root = ensureAllowedWorkDir(workDir);
  assert.equal(fs.existsSync(path.join(root, 'welcome.txt')), true);
  assert.throws(() => resolveSafePath(workDir, '../package.json'), FolderGuardError);
  console.log('✓ guard: welcome.txt seeded and "../package.json" refused');

  // 21–24: [R] tools run immediately and log
  let r = await run('fs.list', { path: '.' });
  assert.equal(r.code, 200);
  assert.ok(r.json.entries.some((e) => e.name === 'welcome.txt'));
  assert.equal(lastLog().status, 'ok');

  r = await run('fs.stat', { path: 'welcome.txt' });
  assert.equal(r.code, 200);
  assert.equal(r.json.stat.type, 'file');
  assert.ok(r.json.stat.size > 0);

  r = await run('fs.read', { path: 'welcome.txt' });
  assert.equal(r.code, 200);
  assert.match(r.json.content, /Tyler Tower local work folder/);

  r = await run('fs.read', { path: '../package.json' });
  assert.equal(r.code, 403);
  assert.equal(r.json.code, 'OUTSIDE_ALLOWED_FOLDER');
  assert.equal(lastLog().status, 'refused');
  console.log('✓ [R] fs.list / fs.stat / fs.read inside run and log; outside read refused (403, logged)');

  r = await run('fs.search', { query: 'Tyler' });
  assert.equal(r.code, 200);
  assert.ok(r.json.matches.some((m) => m.path.endsWith('welcome.txt')));
  console.log(`✓ [R] fs.search found ${r.json.matches.length} match(es) in ${r.json.scanned} file(s)`);

  r = await run('fs.delete', { path: '../evil.txt' });
  assert.equal(r.code, 403);
  const apprCountAtRefusal = api.db.prepare('SELECT COUNT(*) AS n FROM approvals').get().n;
  assert.equal(apprCountAtRefusal, 0);
  console.log('✓ guard: [X] fs.delete outside refused at queue time (no approval created)');

  r = await run('fs.shred', {});
  assert.equal(r.code, 400);
  assert.match(r.json.error, /Unknown tool/);

  // 25: fs.mkdir [W] queue -> approve -> executes
  r = await run('fs.mkdir', { path: 'notes' });
  assert.equal(r.code, 202);
  assert.equal(r.json.pendingApproval, true);
  const mkdirId = r.json.approvalId;
  assert.equal(pendingRow(mkdirId).status, 'pending');
  assert.equal(fs.existsSync(path.join(workDir, 'notes')), false);

  r = await decide(mkdirId, 'approved');
  assert.equal(r.code, 200);
  assert.equal(r.json.execution.status, 'ok');
  assert.equal(fs.existsSync(path.join(workDir, 'notes')), true);
  assert.equal(pendingRow(mkdirId).status, 'executed');
  assert.equal(lastLog().tool, 'fs.mkdir');
  assert.equal(lastLog().status, 'ok');
  console.log('✓ [W] fs.mkdir queued (202), executed on approve, logged ok');

  // 26: fs.write execute-on-approve + no double execution
  r = await run('fs.write', { path: 'notes/a.txt', content: 'phase 8b line 1' });
  assert.equal(r.code, 202);
  const writeId = r.json.approvalId;
  r = await decide(writeId, 'approved');
  assert.equal(r.json.execution.status, 'ok');
  assert.equal(fs.readFileSync(path.join(workDir, 'notes', 'a.txt'), 'utf8'), 'phase 8b line 1');

  r = await decide(writeId, 'approved');
  assert.equal(r.json.execution, null);
  assert.equal(pendingRow(writeId).status, 'executed');
  console.log('✓ [W] fs.write executed once on approve; re-decide is a no-op');

  // 27: fs.append
  r = await run('fs.append', { path: 'notes/a.txt', content: '\nline 2' });
  r = await decide(r.json.approvalId, 'approved');
  assert.equal(r.json.execution.status, 'ok');
  assert.match(fs.readFileSync(path.join(workDir, 'notes', 'a.txt'), 'utf8'), /line 2$/);

  r = await run('fs.search', { query: 'line 2' });
  assert.ok(r.json.matches.some((m) => m.path === 'notes\\a.txt' || m.path === 'notes/a.txt'));
  console.log('✓ [W] fs.append executed; fs.search sees the appended line');

  // 28: fs.copy
  r = await run('fs.copy', { path: 'notes/a.txt', to: 'notes/b.txt' });
  r = await decide(r.json.approvalId, 'approved');
  assert.equal(r.json.execution.status, 'ok');
  assert.equal(fs.readFileSync(path.join(workDir, 'notes', 'b.txt'), 'utf8'), fs.readFileSync(path.join(workDir, 'notes', 'a.txt'), 'utf8'));

  // 29: fs.move
  r = await run('fs.move', { path: 'notes/b.txt', to: 'notes/c.txt' });
  r = await decide(r.json.approvalId, 'approved');
  assert.equal(r.json.execution.status, 'ok');
  assert.equal(fs.existsSync(path.join(workDir, 'notes', 'b.txt')), false);
  assert.equal(fs.existsSync(path.join(workDir, 'notes', 'c.txt')), true);

  // Overwrite move: replaced destination is recycled, never rm'd
  r = await run('fs.write', { path: 'notes/d.txt', content: 'old destination' });
  r = await decide(r.json.approvalId, 'approved');
  r = await run('fs.write', { path: 'notes/e.txt', content: 'new source' });
  r = await decide(r.json.approvalId, 'approved');
  r = await run('fs.move', { path: 'notes/e.txt', to: 'notes/d.txt', overwrite: true });
  r = await decide(r.json.approvalId, 'approved');
  assert.equal(r.json.execution.status, 'ok', JSON.stringify(r.json.execution));
  assert.match(r.json.execution.result, /previous destination moved to Recycle Bin/);
  assert.equal(fs.readFileSync(path.join(workDir, 'notes', 'd.txt'), 'utf8'), 'new source');

  r = await run('fs.move', { path: 'notes/c.txt', to: 'notes/c.txt' });
  assert.equal(r.code, 202);
  r = await decide(r.json.approvalId, 'approved');
  assert.equal(r.json.execution.status, 'error');
  assert.equal(pendingRow(r.json.id).status, 'failed');
  console.log('✓ [W] fs.copy + fs.move executed; invalid same-path move recorded as failed');

  // 30: fs.delete [X]
  r = await run('fs.delete', { path: 'notes/c.txt' });
  assert.equal(r.code, 202);
  assert.match(r.json.log.tool, /fs.delete/);
  r = await decide(r.json.approvalId, 'approved');
  assert.equal(r.json.execution.status, 'ok');
  assert.match(r.json.execution.result, /Moved to Recycle Bin: notes[\\/]c\.txt \(file\) — recoverable, nothing permanent/);
  assert.equal(fs.existsSync(path.join(workDir, 'notes', 'c.txt')), false);
  console.log('✓ [X] fs.delete executed on approve → Recycle Bin (recoverable, X gate honoured)');

  // Denial path: nothing executes
  r = await run('fs.write', { path: 'notes/denied.txt', content: 'should not exist' });
  const deniedId = r.json.approvalId;
  r = await decide(deniedId, 'denied');
  assert.equal(r.json.execution.status, 'denied');
  assert.equal(fs.existsSync(path.join(workDir, 'notes', 'denied.txt')), false);
  assert.equal(pendingRow(deniedId).status, 'denied');
  assert.equal(lastLog().status, 'denied');
  console.log('✓ deny: pending fs.write never executes; pending row + log marked denied');

  // Root delete refused at execution
  r = await run('fs.delete', { path: '.' });
  r = await decide(r.json.approvalId, 'approved');
  assert.equal(r.json.execution.status, 'error');
  assert.match(r.json.execution.result, /Refusing to delete the allowed work folder root/);
  assert.equal(fs.existsSync(workDir), true);
  console.log('✓ [X] root delete refused at execution; work folder intact');

  // Logs endpoint shows the 10 tools
  const logs = await fetch(`${baseUrl}/api/v2/logs`).then((res) => res.json());
  const toolsSeen = new Set(logs.logs.map((l) => l.tool));
  for (const t of ['fs.list', 'fs.stat', 'fs.read', 'fs.search', 'fs.mkdir', 'fs.write', 'fs.append', 'fs.move', 'fs.copy', 'fs.delete']) {
    assert.ok(toolsSeen.has(t), `action_logs missing ${t}`);
  }
  const statuses = new Set(logs.logs.map((l) => l.status));
  for (const s of ['ok', 'refused', 'pending_approval', 'denied']) {
    assert.ok(statuses.has(s), `action_logs missing status ${s}`);
  }
  console.log(`✓ logs: ${logs.logs.length} rows cover all 10 tools and statuses ok/refused/pending_approval/denied`);

  console.log('\nPhase 8B complete: 10/10 file tools verified.');
} finally {
  server.close();
  api.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

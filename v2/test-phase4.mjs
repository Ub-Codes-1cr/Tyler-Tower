// Tyler Tower v2 — Phase 4 Verification Suite
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { loadV2Config } from './config.mjs';
import { openDatabase } from './db.mjs';
import { peekNextTask, transitionTask } from './queue.mjs';
import { configureTailscaleServe, ensureWorkerToken, isTailscaleIp } from './tailscale.mjs';
import { WorkerNodeClient } from './worker-node.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tyler-v2-p4-'));
const dbPath = path.join(tmpDir, 'phase4.db');
const cfg = loadV2Config({ dbPath, dataDir: tmpDir });
const { db } = openDatabase({ cfg });

function check(name, fn) {
  try {
    const detail = fn();
    console.log(`✓ ${name}${detail ? ' — ' + detail : ''}`);
  } catch (err) {
    console.error(`✗ ${name} — ${err.stack || err.message}`);
    process.exitCode = 1;
  }
}

check('tailscale: CGNAT IP check + dry-run serve command + worker token', () => {
  assert.equal(isTailscaleIp('100.101.202.5'), true);
  assert.equal(isTailscaleIp('127.0.0.1'), true);
  assert.equal(isTailscaleIp('8.8.8.8'), false);
  const dry = configureTailscaleServe({ port: 4520, dryRun: true, db });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.plannedCommand, 'tailscale serve --bg 4520');
  const tok = ensureWorkerToken(db);
  assert.match(tok, /^ttw_/);
  return 'CGNAT filter + dry-run serve + worker token verified';
});

const ts = new Date().toISOString();
db.prepare(`
  INSERT INTO tasks (id, title, source_list, division, assigned_agent, state, priority, estimated_minutes, created_at)
  VALUES ('w-task-1', 'Worker remote task test', 'test', 'ops', 'olead', 'queued', 80, 15, ?)
`).run(ts);

const tok = ensureWorkerToken(db);
const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
  if (req.headers['x-tyler-worker-token'] !== tok) {
    res.writeHead(401);
    return res.end(JSON.stringify({ error: 'unauthorized' }));
  }
  if (req.url === '/api/v2/worker/claim') {
    const task = peekNextTask(db);
    if (task && !body.dryRun) transitionTask(db, task.id, 'in_progress', { actor: body.workerId });
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ task }));
  }
  if (req.url === '/api/v2/worker/complete') {
    const updated = transitionTask(db, body.taskId, body.outcome === 'completed' ? 'done' : 'failed', {
      actor: body.workerId,
      resultArtifactLink: body.artifactPath || null,
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, state: updated.state }));
  }
  res.writeHead(404);
  res.end();
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

try {
  const dryWorker = new WorkerNodeClient({
    masterUrl: `http://127.0.0.1:${port}`,
    token: tok,
    workerId: 'ubuntu-pc',
    dryRun: true,
  });
  const dryRes = await dryWorker.runOnce();
  assert.equal(dryRes.action, 'dry_run_would_execute');
  assert.equal(db.prepare("SELECT state FROM tasks WHERE id = 'w-task-1'").get().state, 'queued');

  const liveWorker = new WorkerNodeClient({
    masterUrl: `http://127.0.0.1:${port}`,
    token: tok,
    workerId: 'ubuntu-pc',
    dryRun: false,
    executor: async (task) => ({ outcome: 'completed', artifactPath: `/tmp/${task.id}.md` }),
  });
  const liveRes = await liveWorker.runOnce();
  assert.equal(liveRes.action, 'completed');
  assert.equal(db.prepare("SELECT state FROM tasks WHERE id = 'w-task-1'").get().state, 'done');
  console.log('✓ worker-node: remote claim -> execute -> SQLite done over HTTP verified');
} finally {
  server.close();
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

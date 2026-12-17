// Tyler Tower v2 — Phase 8K Verification Suite (async job runner)
// Proves: approving yt.transcript returns immediately (no HTTP hang), the job runs in the
// background, yt.job reports its state, the server keeps answering while it runs, and a
// failed job is recorded honestly as error in tool_jobs, pending_tool_calls and action_logs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createV2Api } from './api.mjs';
import { loadV2Config } from './config.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tyler-v2-p8k-'));
const workDir = path.join(tmpDir, 'work');
fs.mkdirSync(workDir, { recursive: true });
const dbPath = path.join(tmpDir, 'phase8k.db');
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  // yt.job [R] before any job exists
  let r = await run('yt.job', {});
  assert.equal(r.code, 200, JSON.stringify(r.json));
  assert.match(r.json.log.result, /No async jobs yet/);

  // Queue a transcript for a video that does not exist: yt-dlp fails fast, no whisper needed
  r = await run('yt.transcript', { url: 'https://youtu.be/AAAAAAAAAAA', path: 'research/async-proof.md' });
  assert.equal(r.code, 202, JSON.stringify(r.json));
  const approvalId = r.json.approvalId;
  assert.equal(r.json.log.status, 'pending_approval');

  // Approve: must return immediately with a running job, not block on yt-dlp
  const t0 = Date.now();
  r = await decide(approvalId, 'approved');
  const elapsed = Date.now() - t0;
  assert.equal(r.code, 200, JSON.stringify(r.json));
  assert.equal(r.json.execution.status, 'running');
  assert.ok(r.json.execution.jobId, 'approval must name the job id');
  assert.ok(elapsed < 3000, `approval took ${elapsed}ms — it should not wait for the job`);
  const jobId = r.json.execution.jobId;
  console.log(`✓ yt.transcript approve returned in ${elapsed}ms with job ${jobId} (status running)`);

  // Re-decide must never start a second job
  await decide(approvalId, 'approved');
  assert.equal(api.db.prepare('SELECT COUNT(*) AS n FROM tool_jobs WHERE approval_id = ?').get(approvalId).n, 1);

  // Poll yt.job — the server keeps answering while the job runs
  let job = null;
  const deadline = Date.now() + 150000;
  while (Date.now() < deadline) {
    r = await run('yt.job', { id: jobId });
    assert.equal(r.code, 200, JSON.stringify(r.json));
    job = r.json.job;
    if (job.status !== 'running') break;
    await sleep(1000);
  }
  assert.ok(job, 'yt.job returned no job');
  assert.notEqual(job.status, 'running', 'job did not finish within 150s');
  assert.equal(job.status, 'error');
  assert.ok(job.result.length > 0, 'failed job must record why');
  console.log(`✓ yt.job: server stayed responsive; job ended ${job.status} · ${job.result.slice(0, 90)}`);

  // The underlying pending call and the action log agree with the job
  const pending = api.db.prepare('SELECT status, result FROM pending_tool_calls WHERE approval_id = ?').get(approvalId);
  assert.equal(pending.status, 'failed');
  assert.equal(pending.result, job.result);
  assert.equal(logCount('yt.transcript', 'pending_approval'), 1);
  assert.equal(logCount('yt.transcript', 'error'), 1);
  assert.ok(logCount('yt.job', 'ok') >= 1);

  // Listing jobs without an id
  r = await run('yt.job', {});
  assert.equal(r.json.jobs.length, 1);
  assert.equal(r.json.jobs[0].id, jobId);

  // Unknown job id is honestly not found
  r = await run('yt.job', { id: 'job-does-not-exist' });
  assert.equal(r.code, 404, JSON.stringify(r.json));

  // Deny starts no job at all
  r = await run('yt.transcript', { url: 'https://youtu.be/BBBBBBBBBBB' });
  r = await decide(r.json.approvalId, 'denied');
  assert.equal(r.json.execution.status, 'denied');
  assert.equal(api.db.prepare('SELECT COUNT(*) AS n FROM tool_jobs').get().n, 1);

  // Restart recovery: a leftover running row is marked interrupted by the next start
  api.db.prepare(`
    INSERT INTO tool_jobs (id, approval_id, tool, input_json, status, started_at)
    VALUES ('job-leftover', NULL, 'yt.transcript', '{}', 'running', ?)
  `).run(new Date(Date.now() - 3600000).toISOString());
  const api2 = createV2Api({ cfg, dbPath, dataDir: tmpDir });
  try {
    const swept = api2.db.prepare("SELECT status, result FROM tool_jobs WHERE id = 'job-leftover'").get();
    assert.equal(swept.status, 'error');
    assert.match(swept.result, /interrupted by server restart/);
    r = await run('yt.job', { id: 'job-leftover' });
    assert.equal(r.json.job.status, 'error');
  } finally {
    api2.close();
  }
  console.log('✓ restart: leftover running job marked interrupted — no dead job reports "running"');

  // Registry now lists 45 tools
  r = await run('yt.whisper', {});
  assert.equal(r.code, 400);
  assert.match(r.json.error, /Unknown tool/);
  assert.equal(r.json.tools.length, 45);
  console.log('✓ registry: 45 tools (… + 1 yt.job); deny starts no job');

  console.log('\nPhase 8K complete: long transcripts run as background jobs; approvals never hang.');
} finally {
  server.close();
  api.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

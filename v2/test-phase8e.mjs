// Tyler Tower v2 — Phase 8E Verification Suite (YouTube research)
// Proves: yt.meta [R] reads real YouTube metadata with yt-dlp, and yt.transcript [W]
// queues into Approvals, then saves a real transcript inside work/research (captions
// first, local Whisper fallback). Scratch files are moved to the trash folder.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createV2Api } from './api.mjs';
import { loadV2Config } from './config.mjs';
import { validateYouTubeUrl, ResearchToolError } from './research-tools.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tyler-v2-p8e-'));
const workDir = path.join(tmpDir, 'work');
const dbPath = path.join(tmpDir, 'phase8e.db');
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

const VIDEO = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
const VIDEO_ID = 'dQw4w9WgXcQ';

try {
  // URL allowlist straight from the module
  assert.throws(() => validateYouTubeUrl('https://example.com/video'), (err) => err.code === 'INVALID_URL');
  assert.throws(() => validateYouTubeUrl('https://www.youtube.com/playlist?list=PL123'), (err) => err.code === 'INVALID_URL');
  assert.throws(() => validateYouTubeUrl('https://www.youtube.com/@channel'), ResearchToolError);
  assert.equal(validateYouTubeUrl('https://youtu.be/dQw4w9WgXcQ'), 'https://youtu.be/dQw4w9WgXcQ');
  console.log('✓ url guard: non-YouTube, playlist and channel URLs refused; video URL accepted');

  // yt.meta [R] against the real video
  let r = await run('yt.meta', { url: VIDEO });
  assert.equal(r.code, 200, JSON.stringify(r.json).slice(0, 400));
  assert.equal(r.json.status, 'ok');
  assert.match(r.json.title, /rick astley/i);
  assert.ok(r.json.duration > 180 && r.json.duration < 300, `duration ${r.json.duration}`);
  assert.equal(lastLog().tool, 'yt.meta');
  assert.equal(lastLog().approval_level, 'R');
  assert.equal(lastLog().status, 'ok');
  console.log(`✓ [R] yt.meta: "${r.json.title}" · ${Math.round(r.json.duration / 60)} min · ${r.json.channel}`);

  // yt.transcript [W]: outside path refused at queue time
  let before = approvalCount();
  r = await run('yt.transcript', { url: VIDEO, path: '../evil.md' });
  assert.equal(r.code, 403);
  assert.equal(r.json.code, 'OUTSIDE_ALLOWED_FOLDER');
  assert.equal(approvalCount(), before);
  r = await run('yt.transcript', { url: 'https://example.com/video' });
  assert.equal(r.code, 400);
  assert.equal(r.json.code, 'INVALID_URL');
  assert.equal(approvalCount(), before);
  console.log('✓ guard: outside transcript path refused (403) and non-YouTube URL refused (400)');

  // Queue: nothing written before approval
  r = await run('yt.transcript', { url: VIDEO });
  assert.equal(r.code, 202, JSON.stringify(r.json).slice(0, 400));
  const trId = r.json.approvalId;
  assert.equal(pendingRow(trId).approval_level, 'W');
  assert.equal(fs.existsSync(path.join(workDir, 'research')), false);
  console.log('✓ [W] yt.transcript queued (202); work/research not created yet');

  // Approve: returns immediately, transcript job runs in the background (Phase 8K)
  r = await decide(trId, 'approved');
  assert.equal(r.code, 200);
  assert.equal(r.json.execution.status, 'running', JSON.stringify(r.json.execution));
  const jobId = r.json.execution.jobId;
  assert.ok(jobId, 'approval must name the job id');
  let job = null;
  const deadline = Date.now() + 300000;
  while (Date.now() < deadline) {
    r = await run('yt.job', { id: jobId });
    job = r.json.job;
    if (job.status !== 'running') break;
    await new Promise((res) => setTimeout(res, 1000));
  }
  assert.equal(job?.status, 'done', JSON.stringify(job));
  const mdPath = path.join(workDir, 'research', `${VIDEO_ID}.md`);
  assert.equal(fs.existsSync(mdPath), true);
  const md = fs.readFileSync(mdPath, 'utf8');
  assert.match(md, /^# /);
  assert.match(md, new RegExp(`watch\\?v=${VIDEO_ID}`));
  assert.match(md, /- Source: (captions|whisper)/);
  assert.match(md, /never gonna/i);
  assert.equal(pendingRow(trId).status, 'executed');
  const trLog = api.db.prepare("SELECT * FROM action_logs WHERE tool = 'yt.transcript' ORDER BY id DESC LIMIT 1").get();
  assert.equal(trLog.status, 'ok');
  const src = md.match(/- Source: ([^\n]+)/)?.[1];
  console.log(`✓ [W] approved transcript saved: research/${VIDEO_ID}.md (${md.length} bytes, source ${src})`);

  // Scratch audio/vtt moved out of work/ into the trash folder (never deleted)
  const researchEntries = fs.readdirSync(path.join(workDir, 'research'));
  assert.deepEqual(researchEntries.filter((n) => n.startsWith('.tmp-')), []);
  const trashEntries = fs.existsSync(cfg.trashDir) ? fs.readdirSync(cfg.trashDir) : [];
  assert.ok(trashEntries.some((n) => n.startsWith('.tmp-')), 'scratch folder not moved to trash');
  console.log(`✓ scratch: temp folder moved to trash (${trashEntries.length} entr(y/ies)), nothing deleted`);

  // Decline writes nothing
  r = await run('yt.transcript', { url: VIDEO, path: 'research/denied.md' });
  const denyId = r.json.approvalId;
  r = await decide(denyId, 'denied');
  assert.equal(r.json.execution.status, 'denied');
  assert.equal(fs.existsSync(path.join(workDir, 'research', 'denied.md')), false);
  assert.equal(pendingRow(denyId).status, 'denied');
  console.log('✓ deny: transcript never runs; pending row marked denied');

  r = await decide(trId, 'approved');
  assert.equal(r.json.execution, null);
  console.log('✓ re-decide is a no-op (transcript executed once)');

  // Registry now lists 20 tools
  r = await run('yt.playlist', {});
  assert.equal(r.code, 400);
  assert.match(r.json.error, /Unknown tool/);
  assert.equal(r.json.tools.length, 45);
  console.log('✓ registry: 45 tools (10 file + 8 shell/git/gh + 2 browser + 3 research + 5 schedule + 6 planning + 3 calendar + 2 mail + 5 errands + 1 google)');

  const logs = await fetch(`${baseUrl}/api/v2/logs`).then((res) => res.json());
  const toolsSeen = new Set(logs.logs.map((l) => l.tool));
  for (const t of ['yt.meta', 'yt.transcript']) assert.ok(toolsSeen.has(t), `action_logs missing ${t}`);
  console.log(`✓ logs: ${logs.logs.length} rows include yt.meta + yt.transcript`);

  console.log('\nPhase 8E complete: yt.meta [R] + yt.transcript [W] verified against real YouTube.');
} finally {
  server.close();
  api.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

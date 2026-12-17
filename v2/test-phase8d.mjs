// Tyler Tower v2 — Phase 8D Verification Suite (Playwright browser)
// Proves: browser.read [R] reads a real page headlessly and logs; browser.screenshot [W]
// queues into Approvals and writes a PNG inside the work folder only when approved;
// bad URLs and outside output paths are refused before Approvals.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createV2Api } from './api.mjs';
import { loadV2Config } from './config.mjs';
import { validatedUrl, BrowserToolError } from './browser-tools.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tyler-v2-p8d-'));
const workDir = path.join(tmpDir, 'work');
const dbPath = path.join(tmpDir, 'phase8d.db');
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

// Local fixture site the headless browser will visit
const fixture = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><html><head><title>${req.url === '/second' ? 'Fixture Two' : 'Fixture One'}</title></head>
    <body><h1>Tyler fixture</h1><p>phase8d marker text</p></body></html>`);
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
const lastLog = () => api.db.prepare('SELECT * FROM action_logs ORDER BY id DESC LIMIT 1').get();
const pendingRow = (id) => api.db.prepare('SELECT * FROM pending_tool_calls WHERE approval_id = ?').get(id);
const approvalCount = () => api.db.prepare('SELECT COUNT(*) AS n FROM approvals').get().n;

try {
  // URL validation straight from the module
  assert.throws(() => validatedUrl('file:///C:/Windows/win.ini'), (err) => err.code === 'INVALID_URL');
  assert.throws(() => validatedUrl('not a url'), BrowserToolError);
  assert.equal(validatedUrl('https://example.com'), 'https://example.com/');
  console.log('✓ url guard: file:// and garbage refused; https accepted');

  // browser.read [R]: runs immediately against a real page
  let r = await run('browser.read', { url: fixtureUrl });
  assert.equal(r.code, 200, JSON.stringify(r.json));
  assert.equal(r.json.status, 'ok');
  assert.equal(r.json.title, 'Fixture One');
  assert.equal(r.json.httpStatus, 200);
  assert.match(r.json.text, /phase8d marker text/);
  assert.equal(lastLog().tool, 'browser.read');
  assert.equal(lastLog().approval_level, 'R');
  assert.equal(lastLog().status, 'ok');
  console.log('✓ [R] browser.read returned title + text from the live page (logged R ok)');

  r = await run('browser.read', { url: fixtureUrl + 'second' });
  assert.equal(r.code, 200);
  assert.equal(r.json.title, 'Fixture Two');
  console.log('✓ [R] browser.read follows real navigation (second fixture page)');

  // Bad input refused before any execution
  r = await run('browser.read', {});
  assert.equal(r.code, 400);
  assert.equal(r.json.code, 'INVALID_URL');
  r = await run('browser.read', { url: 'file:///C:/Windows/win.ini' });
  assert.equal(r.code, 400);
  assert.equal(r.json.code, 'INVALID_URL');
  console.log('✓ [R] missing url and file:// refused (400, logged error)');

  // browser.screenshot [W]: queues, does not write before approval
  const shotPath = 'browser-shots/proof.png';
  r = await run('browser.screenshot', { url: fixtureUrl, path: shotPath });
  assert.equal(r.code, 202, JSON.stringify(r.json));
  assert.equal(r.json.pendingApproval, true);
  const shotId = r.json.approvalId;
  assert.equal(pendingRow(shotId).approval_level, 'W');
  assert.equal(fs.existsSync(path.join(workDir, shotPath)), false);
  console.log('✓ [W] browser.screenshot queued (202), no file written yet');

  r = await decide(shotId, 'approved');
  assert.equal(r.code, 200);
  assert.equal(r.json.execution.status, 'ok', JSON.stringify(r.json.execution));
  const absShot = path.join(workDir, shotPath);
  assert.equal(fs.existsSync(absShot), true);
  const head = fs.readFileSync(absShot).subarray(0, 8);
  assert.equal(head.toString('hex'), '89504e470d0a1a0a'); // PNG magic
  assert.ok(fs.statSync(absShot).size > 500);
  assert.equal(pendingRow(shotId).status, 'executed');
  assert.equal(lastLog().tool, 'browser.screenshot');
  assert.equal(lastLog().status, 'ok');
  console.log(`✓ [W] approved screenshot wrote a real PNG (${fs.statSync(absShot).size} bytes), logged ok`);

  r = await decide(shotId, 'approved');
  assert.equal(r.json.execution, null);
  console.log('✓ [W] re-decide is a no-op (executed once)');

  // Safety: outside output path and bad url refused at queue time
  let before = approvalCount();
  r = await run('browser.screenshot', { url: fixtureUrl, path: '../evil.png' });
  assert.equal(r.code, 403);
  assert.equal(r.json.code, 'OUTSIDE_ALLOWED_FOLDER');
  assert.equal(approvalCount(), before);
  r = await run('browser.screenshot', { url: 'javascript:alert(1)', path: 'x.png' });
  assert.equal(r.code, 400);
  assert.equal(r.json.code, 'INVALID_URL');
  assert.equal(approvalCount(), before);
  console.log('✓ guard: "../evil.png" refused (403) and javascript: URL refused (400); no approvals created');

  // Denial writes nothing
  r = await run('browser.screenshot', { url: fixtureUrl, path: 'browser-shots/denied.png' });
  const denyId = r.json.approvalId;
  r = await decide(denyId, 'denied');
  assert.equal(r.json.execution.status, 'denied');
  assert.equal(fs.existsSync(path.join(workDir, 'browser-shots/denied.png')), false);
  assert.equal(pendingRow(denyId).status, 'denied');
  console.log('✓ deny: screenshot never runs, pending row marked denied');

  // Registry now lists browser tools
  r = await run('browser.click', {});
  assert.equal(r.code, 400);
  assert.match(r.json.error, /Unknown tool/);
  assert.equal(r.json.tools.length, 45);
  console.log('✓ registry: 45 tools listed (10 file + 8 shell/git/gh + 2 browser + 3 research + 5 schedule + 6 planning + 3 calendar + 2 mail + 5 errands + 1 google); unknown rejected');

  const logs = await fetch(`${baseUrl}/api/v2/logs`).then((res) => res.json());
  const toolsSeen = new Set(logs.logs.map((l) => l.tool));
  for (const t of ['browser.read', 'browser.screenshot']) assert.ok(toolsSeen.has(t), `action_logs missing ${t}`);
  const statuses = new Set(logs.logs.map((l) => l.status));
  for (const s of ['ok', 'pending_approval', 'denied', 'error']) assert.ok(statuses.has(s), `action_logs missing ${s}`);
  console.log(`✓ logs: ${logs.logs.length} rows cover both browser tools and statuses ok/pending_approval/denied/error`);

  console.log('\nPhase 8D complete: browser.read [R] + browser.screenshot [W] verified.');
} finally {
  server.close();
  fixture.close();
  api.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

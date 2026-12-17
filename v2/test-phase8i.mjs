// Tyler Tower v2 — Phase 8I Verification Suite (local errands)
// Proves: errand.add stores real options [W], compare ranks by true unit price per currency
// (never mixing currencies), errand.order writes a prepared sheet and stops before payment,
// errand.night reads the real queue. Nothing is ordered, booked or paid.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createV2Api } from './api.mjs';
import { loadV2Config } from './config.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tyler-v2-p8i-'));
const workDir = path.join(tmpDir, 'work');
fs.mkdirSync(workDir, { recursive: true });
const dbPath = path.join(tmpDir, 'phase8i.db');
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

async function addAndApprove(input) {
  const r = await run('errand.add', input);
  assert.equal(r.code, 202, JSON.stringify(r.json));
  const d = await decide(r.json.approvalId, 'approved');
  assert.equal(d.json.execution.status, 'ok', JSON.stringify(d.json.execution));
  return d.json.execution.log?.result ? r : r;
}

try {
  // Seed one queued task so errand.night has a real step
  api.db.prepare(`
    INSERT INTO tasks (id, title, description, source_list, division, state, priority, estimated_minutes, created_at)
    VALUES ('n-tiny', 'Water the plants', '', 'phase8i-seed', 'ops', 'queued', 50, 10, '2026-12-01T00:00:00Z')
  `).run();

  // errand.add [W] — validation at queue time
  let r = await run('errand.add', { kind: 'spaceship', title: 'x', price: 1, currency: 'INR' });
  assert.equal(r.code, 400);
  r = await run('errand.add', { kind: 'shop', price: 1, currency: 'INR' });
  assert.equal(r.code, 400);
  r = await run('errand.add', { kind: 'shop', title: 'x', price: -5, currency: 'INR' });
  assert.equal(r.code, 400);
  r = await run('errand.add', { kind: 'shop', title: 'x', price: 1, currency: 'INR!' });
  assert.equal(r.code, 400);
  r = await run('errand.add', { kind: 'shop', title: 'x', price: 1, currency: 'INR', url: 'ftp://x' });
  assert.equal(r.code, 400);
  console.log('✓ guards: bad kind, missing title, negative price, bad currency, bad url refused (400)');

  // Three food candidates, INR — cheapest per UNIT first
  await addAndApprove({ kind: 'food', title: 'Family pack 3 units', price: 300, qty: 3, currency: 'INR', url: 'https://shop.example.com/fam' });
  await addAndApprove({ kind: 'food', title: 'Single wrap', price: 250, qty: 1, currency: 'INR' });
  await addAndApprove({ kind: 'food', title: 'Twin pack', price: 480, qty: 2, currency: 'INR' });
  // One USD candidate for the mixed-currency check
  await addAndApprove({ kind: 'food', title: 'US meal kit', price: 12, qty: 1, currency: 'USD' });
  assert.equal(logCount('errand.add', 'ok'), 4);
  console.log('✓ [W] errand.add approved → 4 rows in errand_options (INR ×3, USD ×1)');

  // errand.list [R]
  r = await run('errand.list', { kind: 'food' });
  assert.equal(r.code, 200);
  assert.equal(r.json.options.length, 4);
  assert.equal(logCount('errand.list', 'ok'), 1);

  // errand.compare [R] — unit price: Family 100 < Twin 240 < Single 250; USD ranked alone
  r = await run('errand.compare', { kind: 'food' });
  assert.equal(r.code, 200, JSON.stringify(r.json));
  const inr = r.json.groups.INR;
  assert.deepEqual(inr.map((o) => o.title), ['Family pack 3 units', 'Twin pack', 'Single wrap']);
  assert.equal(inr[0].unitPrice, 100);
  assert.equal(inr[0].total, 300);
  assert.equal(r.json.groups.USD[0].title, 'US meal kit');
  assert.match(r.json.log.result, /no FX guessing/);
  console.log('✓ [R] errand.compare: real unit-price ranking per currency (Family pack wins at INR 100/unit); USD kept separate');

  r = await run('errand.compare', { kind: 'ride' });
  assert.equal(r.code, 200);
  assert.match(r.json.log.result, /0 candidate options/);
  console.log('✓ compare: empty kind answers honestly (add options with errand.add)');

  // errand.order [W] — prepared sheet with exact totals, stops before payment
  const rows = api.db.prepare("SELECT id FROM errand_options WHERE currency = 'INR'").all();
  r = await run('errand.order', { ids: rows.map((x) => x.id), note: 'Stop before payment.' });
  assert.equal(r.code, 202, JSON.stringify(r.json));
  r = await decide(r.json.approvalId, 'approved');
  assert.equal(r.json.execution.status, 'ok', JSON.stringify(r.json.execution));
  assert.match(r.json.execution.result, /PREPARED ONLY, nothing ordered or paid/);
  assert.equal(r.json.execution.status === 'ok' ? 1 : 0, 1);
  const exec = r.json.execution;
  const sheetRel = exec.result.split(' · ')[0];
  const sheet = path.join(workDir, ...sheetRel.split(/[\\/]/));
  assert.ok(fs.existsSync(sheet), `sheet missing: ${sheet}`);
  const md = fs.readFileSync(sheet, 'utf8');
  assert.match(md, /PREPARED ONLY — nothing was ordered, nothing was paid/);
  assert.match(md, /Family pack 3 units \| 3 \| INR 100\.00 \| INR 300\.00/);
  assert.match(md, /\*\*Total: INR 1,030\.00\*\*/);
  assert.match(md, /https:\/\/shop\.example\.com\/fam/);
  assert.equal(logCount('errand.order', 'ok'), 1);
  console.log('✓ [W] errand.order approved → sheet with exact math (300 + 480 + 250 = 1030, family pack ₹100/unit) and the hard payment stop');

  // Mixed currency and unknown ids refused at execution, nothing written
  const all = api.db.prepare('SELECT id FROM errand_options').all();
  r = await run('errand.order', { ids: all.map((x) => x.id) });
  assert.equal(r.code, 202);
  r = await decide(r.json.approvalId, 'approved');
  assert.equal(r.json.execution.status, 'error');
  assert.match(r.json.execution.result, /mixed currencies/);
  r = await run('errand.order', { ids: ['no-such-id'] });
  assert.equal(r.code, 202);
  r = await decide(r.json.approvalId, 'approved');
  assert.equal(r.json.execution.status, 'error');
  assert.match(r.json.execution.result, /unknown or dropped/);
  assert.equal(fs.readdirSync(path.join(workDir, 'errands')).filter((f) => f.endsWith('.md')).length, 1);
  console.log('✓ refuse: mixed currencies and unknown ids error out, no extra sheet written');

  // Deny writes nothing
  r = await run('errand.order', { ids: rows.map((x) => x.id) });
  assert.equal(r.code, 202);
  r = await decide(r.json.approvalId, 'denied');
  assert.equal(r.json.execution.status, 'denied');
  assert.equal(fs.readdirSync(path.join(workDir, 'errands')).filter((f) => f.endsWith('.md')).length, 1);
  console.log('✓ deny: no sheet written');

  // errand.night [R] — real queue task + a kind question
  r = await run('errand.night', {});
  assert.equal(r.code, 200, JSON.stringify(r.json));
  assert.equal(r.json.step.id, 'n-tiny');
  assert.equal(r.json.step.minutes, 10);
  assert.ok(r.json.question.length > 20);
  assert.equal(logCount('errand.night', 'ok'), 1);
  console.log('✓ [R] errand.night: real smallest task (Water the plants, 10m) + one kind question');

  // Registry now lists 45 tools
  r = await run('errand.pay', {});
  assert.equal(r.code, 400);
  assert.match(r.json.error, /Unknown tool/);
  assert.equal(r.json.tools.length, 45);
  console.log('✓ registry: 45 tools (… + 3 calendar + 2 mail + 5 errands + 2 git write + 1 google status)');

  const logs = await fetch(`${baseUrl}/api/v2/logs`).then((res) => res.json());
  const seen = new Set(logs.logs.map((l) => l.tool));
  for (const t of ['errand.add', 'errand.list', 'errand.compare', 'errand.order', 'errand.night']) {
    assert.ok(seen.has(t), `action_logs missing ${t}`);
  }
  console.log(`✓ logs: ${logs.logs.length} rows cover every errand tool`);

  console.log('\nPhase 8I complete: local errands with real maths; payments and bookings stay with the owner.');
} finally {
  server.close();
  api.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

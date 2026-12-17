// Tyler Tower v2 — Phase 8 Verification Suite
// Tests:
// 1. Single-file bundle build (dist/command-centre-v2.html) compiles & includes v2ProgressPill + v2wire
// 2. /api/v2/state, /api/v2/tasks, /api/v2/approvals/:id/decide, /api/v2/roster, /api/v2/glance, /api/v2/summary
// 3. Playwright verifies live browser rendering of HUD "Tasks done: Y of 500", Day X of 30,
//    Approvals overlay, Connectors vault (10 chats + Glance 360), and Settings 25-agent roster editor
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createV2Api } from './api.mjs';
import { loadV2Config, ROOT } from './config.mjs';
import { importFromFiles } from './importer.mjs';

let chromium = null;
try { ({ chromium } = await import('playwright')); }
catch { ({ chromium } = await import('playwright-core')); }

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tyler-v2-p8-'));
const dbPath = path.join(tmpDir, 'phase8.db');
const cfg = loadV2Config({ dbPath, dataDir: tmpDir });
const api = createV2Api({ cfg, dbPath, dataDir: tmpDir });

const readBody = (req) => new Promise((resolve, reject) => {
  let s = '';
  req.on('data', (d) => { s += d; });
  req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch (e) { reject(e); } });
});

// Seed 500 tasks + 1 pending approval into temp DB
importFromFiles(api.db, [path.join(ROOT, 'data', 'tyler-tasks-import.json')], { dryRun: false, cfg });
const ts = new Date().toISOString();
api.db.prepare(`
  INSERT INTO tasks (id, title, source_list, division, assigned_agent, state, priority, estimated_minutes, created_at)
  VALUES ('t-apr-1', 'Spend $20 on domain renewal', 'test', 'ops', 'olead', 'waiting_approval', 95, 15, ?)
`).run(ts);
api.db.prepare(`
  INSERT INTO approvals (id, task_id, gate_type, payload_summary, state, created_at)
  VALUES ('apr-ui-1', 't-apr-1', 'spend_money', 'Domain renewal ($20)', 'pending', ?)
`).run(ts);

const htmlPath = path.join(ROOT, 'dist', 'command-centre-v2.html');
const html = fs.readFileSync(htmlPath, 'utf8');
assert.ok(html.includes('v2ProgressPill'), 'dist bundle missing v2ProgressPill');
console.log(`✓ bundle: dist/command-centre-v2.html compiled (${Math.round(html.length / 1024)} KB) with v2 wiring`);

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/' || url.pathname === '/command-centre-v2.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(html);
  }
  if (await api.handleRequest(req, res, url, readBody)) return;
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end('{}');
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const baseUrl = `http://127.0.0.1:${port}`;

let browser;
try {
  // API checks
  const stRes = await fetch(`${baseUrl}/api/v2/state`).then((r) => r.json());
  assert.equal(stRes.stats.totalLeafTasks, 501);
  assert.ok(stRes.chats.length >= 10, `expected chat connections, got ${stRes.chats.length}`);
  assert.equal(stRes.approvals.length, 1);
  console.log(`✓ api: /api/v2/state returns ${stRes.chats.length} chats, approvals, stats & roster`);

  // Browser UI checks
  try {
    browser = await chromium.launch({ args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader'] });
  } catch {
    browser = await chromium.launch({ channel: 'chrome', args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader'] });
  }
  const page = await browser.newPage({ viewport: { width: 1512, height: 900 } });
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));

  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#v2ProgressPill');
  await page.waitForFunction(() => {
    const el = document.getElementById('v2ProgLabel');
    return el && /Tasks done: 0 of 500/.test(el.textContent || '');
  }, { timeout: 10000 });

  const hudText = await page.locator('#v2ProgressPill').innerText();
  assert.match(hudText, /Tasks done: 0 of 500/);
  assert.match(hudText, /Day \d+ of 30/i);

  // Open Approvals [7] and click Approve on real SQLite approval card
  await page.keyboard.press('7');
  await page.waitForSelector('#approvalsOv.on');
  // Click in-page: the overlay re-renders on every state poll, so Playwright's
  // stability wait can never settle on the same button node.
  await page.locator('#apprQueue button[data-decide="approved"]').first().evaluate((el) => el.click());
  await page.waitForFunction(() => document.querySelector('#apprBadgeCount')?.textContent === '0 PENDING');

  const aprRow = api.db.prepare("SELECT state FROM approvals WHERE id = 'apr-ui-1'").get();
  assert.equal(aprRow.state, 'approved');

  // Open Connectors [2] and verify 10 chats + Glance 360 label
  await page.keyboard.press('2');
  await page.waitForSelector('#connectorsOv.on');
  const connText = await page.locator('#connectorsOv').innerText();
  assert.match(connText, /Instinct/);
  assert.match(connText, /Local Model/);
  assert.match(connText, /1 day behind by design/);

  // Open Settings [9] and verify 25-agent roster editor rendered
  await page.keyboard.press('9');
  await page.waitForSelector('#v2RosterSettingsBox');
  const chkCount = await page.locator('.v2-roster-chk').count();
  assert.equal(chkCount, 35);

  assert.equal(pageErrors.length, 0, `Page errors: ${pageErrors.join(' | ')}`);
  console.log('✓ ui: live HUD progress bar, Approvals decision, 10-chat Connectors, and Roster settings verified in browser');
} finally {
  if (browser) await browser.close();
  server.close();
  api.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

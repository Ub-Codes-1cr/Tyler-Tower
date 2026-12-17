// Tyler Tower v2 — Phase 2 End-to-End Verification Suite
// Tests:
// 1. AdapterCore --dry-run preview (zero mutations)
// 2. Real Playwright Chromium driving a WhatsApp Web DOM fixture:
//    Search "Instinct" chat -> send multi-line task -> receive interim "working on it" ->
//    wait & send progress/ETA follow-up -> receive final response ->
//    return to Tyler Tower -> save artifact -> record run + state_logs -> mark task done
// 3. Safety gate pause (spend_money -> waiting_approval + approvals table)
// 4. Ranked fallback on rate limit + quota reset recovery (never silently fails)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { BrowserSessionManager } from './adapters/browser-session.mjs';
import { AdapterCore, AdapterError } from './adapters/core.mjs';
import { instinctPlugin, parseWaitMinutesHint } from './adapters/plugins/instinct.mjs';
import { loadV2Config, ROOT } from './config.mjs';
import { openDatabase, setSetting } from './db.mjs';
import { importFromFiles } from './importer.mjs';
import { getQueueStats } from './queue.mjs';
import { TylerDaemon } from './daemon.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tyler-v2-p2-'));
const dbPath = path.join(tmpDir, 'phase2.db');
const dataDir = path.join(tmpDir, 'data');
const trashDir = path.join(dataDir, 'trash');
const profilesDir = path.join(dataDir, 'browser-profiles');

function startMockWhatsAppServer() {
  const html = `<!doctype html>
  <html>
    <head><title>WhatsApp Web (Test Fixture)</title></head>
    <body>
      <div id="pane-side">
        <input-wrap><div contenteditable="true" data-tab="3" aria-label="Search input textbox"></div></input-wrap>
        <div id="chat-list">
          <div role="listitem" data-chat="Other"><span title="Family Group">Family Group</span></div>
          <div role="listitem" data-chat="Instinct"><span title="Instinct">Instinct</span></div>
        </div>
      </div>
      <div id="main" style="display:none">
        <header><span id="chat-header" title="Instinct">Instinct</span></header>
        <div id="messages"></div>
        <footer>
          <div contenteditable="true" data-tab="10" id="compose"></div>
          <button aria-label="Send" id="send-btn">Send</button>
        </footer>
      </div>
      <script>
        const search = document.querySelector('[data-tab="3"]');
        const items = [...document.querySelectorAll('#chat-list [role="listitem"]')];
        const main = document.getElementById('main');
        const msgs = document.getElementById('messages');
        const compose = document.getElementById('compose');
        const sendBtn = document.getElementById('send-btn');

        search.addEventListener('input', () => {
          const q = search.textContent.trim().toLowerCase();
          items.forEach(el => {
            el.style.display = !q || el.textContent.toLowerCase().includes(q) ? 'block' : 'none';
          });
        });

        items.forEach(el => {
          el.addEventListener('click', () => {
            if (el.dataset.chat === 'Instinct') {
              main.style.display = 'block';
            }
          });
        });

        let step = 0;
        function appendIncoming(text) {
          const d = document.createElement('div');
          d.className = 'message-in';
          const span = document.createElement('span');
          span.className = 'selectable-text';
          span.innerText = text;
          d.appendChild(span);
          msgs.appendChild(d);
        }

        sendBtn.addEventListener('click', () => {
          const text = compose.innerText.trim();
          if (!text) return;
          const out = document.createElement('div');
          out.className = 'message-out';
          out.innerText = text;
          msgs.appendChild(out);
          compose.innerText = '';
          step++;
          if (step === 1) {
            // First reply is an interim "working on it" acknowledgment
            setTimeout(() => appendIncoming('Working on it, give me a moment...'), 100);
          } else if (step === 2) {
            // Response to the progress & minutes-left check -> returns real deliverable
            setTimeout(() => appendIncoming('Instinct Deliverable: Found your last LeetCode problem (#217 Contains Duplicate) and queued the next Blind 75 step.'), 150);
          }
        });
      </script>
    </body>
  </html>`;

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

async function check(name, fn) {
  try {
    const detail = await fn();
    console.log(`✓ ${name}${detail ? ' — ' + detail : ''}`);
  } catch (err) {
    console.error(`✗ ${name} — ${err.stack || err.message}`);
    process.exitCode = 1;
  }
}

const { server, url: mockUrl } = await startMockWhatsAppServer();
const cfg = loadV2Config({ dbPath, dataDir, trashDir });
const { db } = openDatabase({ cfg });
const browserManager = new BrowserSessionManager({ profilesDir });

try {
  // Seed real 500 tasks from tyler-tasks-import.json into temp Phase 2 DB
  importFromFiles(db, [path.join(ROOT, 'data', 'tyler-tasks-import.json')], {
    dryRun: false,
    cfg,
    now: new Date('2026-12-06T21:30:00+05:30'),
  });

  // Configure & enable Instinct pointing at local WhatsApp Web fixture with fast test timers
  setSetting(db, 'instinct_config', {
    url: mockUrl,
    chatName: 'Instinct',
    headless: true,
    initialWaitMs: 450,
    progressCheckIntervalMs: 450,
    maxProgressChecks: 2,
    stableMs: 250,
    pollIntervalMs: 100,
    timeoutMs: 20000,
  }, 'test');
  db.prepare(`UPDATE chat_connections SET enabled = 1, health = 'healthy' WHERE id = 'instinct'`).run();

  await check('adapter: dry-run previews candidate & prompt without executing or mutating DB', async () => {
    assert.equal(parseWaitMinutesHint('Still running, wait 3 minutes please'), 3);
    const daemon = new TylerDaemon({ db, cfg, dryRun: true, browserManager });
    daemon.start();
    const tick = await daemon.tick(new Date('2026-12-06T21:31:00+05:30'));
    assert.equal(tick.action, 'dry_run_would_dispatch');
    assert.equal(tick.chatCandidate.id, 'instinct');
    assert.equal(getQueueStats(db).doneCount, 0);
    await daemon.stop('dry_run_done');
    return `candidate=${tick.chatCandidate.id} · 0 mutations`;
  });

  await check('e2e: Playwright WhatsApp search Instinct -> ask -> progress check -> reply -> Tyler Tower done', async () => {
    const daemon = new TylerDaemon({ db, cfg, dryRun: false, browserManager });
    daemon.start();
    const tick = await daemon.tick(new Date('2026-12-06T21:32:00+05:30'));
    assert.equal(tick.outcome, 'completed');
    assert.equal(tick.chatUsed, 'instinct');
    assert.match(tick.reply, /Instinct Deliverable:/);
    assert.ok(fs.existsSync(tick.artifactPath), 'artifact file should exist');

    const progressEvents = db.prepare(`
      SELECT event FROM state_logs
      WHERE entity_type = 'chat' AND entity_id = 'instinct'
    `).all().map((r) => r.event);
    assert.ok(progressEvents.includes('whatsapp_prompt_sent'));
    assert.ok(progressEvents.includes('whatsapp_progress_check_sent'));

    const stats = getQueueStats(db);
    assert.equal(stats.doneCount, 1);
    assert.equal(stats.progressLabel, 'Tasks done: 1 of 500');

    await daemon.stop('e2e_done');
    return `${stats.progressLabel} · search + progress-check + artifact saved`;
  });

  await check('safety-gate: spend_money task pauses into approvals without dispatching', async () => {
    const core = new AdapterCore({ db, cfg, plugins: [instinctPlugin], browserManager });
    const ts = new Date().toISOString();
    db.prepare(`
      INSERT INTO tasks (id, title, description, source_list, division, assigned_agent, state, priority, estimated_minutes, created_at)
      VALUES ('t-spend-1', 'Purchase cloud GPU credits ($50)', 'Payment required', 'test', 'ops', 'olead', 'queued', 99, 15, ?)
    `).run(ts);
    const task = db.prepare("SELECT * FROM tasks WHERE id = 't-spend-1'").get();
    const res = await core.executeTask(task);
    assert.equal(res.outcome, 'approval_paused');
    assert.equal(res.gate.gateType, 'spend_money');
    assert.equal(db.prepare("SELECT state FROM tasks WHERE id = 't-spend-1'").get().state, 'waiting_approval');
    return `paused in approvals (${res.gate.gateType})`;
  });

  await check('fallback: rate-limited primary falls down ranked list & recovers at reset', async () => {
    const pluginA = {
      id: 'instinct',
      strengths: ['general'],
      async sendPrompt() {
        throw new AdapterError('429 rate limit', { code: 'RATE_LIMITED', retryAfterMs: 5000 });
      },
    };
    const pluginLocal = {
      id: 'local-llm',
      strengths: ['general'],
      async sendPrompt({ task }) {
        return { reply: `Local fallback completed: ${task.title}`, tokensIn: 10, tokensOut: 20, costUsd: 0 };
      },
    };
    db.prepare("UPDATE chat_connections SET enabled = 1, health = 'healthy', quota_state = 'ok' WHERE id IN ('instinct', 'local-llm')").run();
    const core = new AdapterCore({ db, cfg, plugins: [pluginA, pluginLocal], browserManager });

    const ts = new Date().toISOString();
    db.prepare(`
      INSERT INTO tasks (id, title, source_list, division, assigned_agent, state, priority, estimated_minutes, created_at)
      VALUES ('t-fb-1', 'Check local fallback works', 'test', 'ops', 'olead', 'queued', 90, 15, ?)
    `).run(ts);
    const t1 = db.prepare("SELECT * FROM tasks WHERE id = 't-fb-1'").get();
    const r1 = await core.executeTask(t1);
    assert.equal(r1.outcome, 'completed');
    assert.equal(r1.chatUsed, 'local-llm');

    db.prepare("UPDATE chat_connections SET quota_state = 'rate_limited', quota_reset_at = '2026-12-06T16:00:00.000Z' WHERE id IN ('instinct', 'local-llm')").run();
    db.prepare(`
      INSERT INTO tasks (id, title, source_list, division, assigned_agent, state, priority, estimated_minutes, created_at)
      VALUES ('t-rl-1', 'Wait for quota reset', 'test', 'ops', 'olead', 'queued', 90, 15, ?)
    `).run(ts);
    const t2 = db.prepare("SELECT * FROM tasks WHERE id = 't-rl-1'").get();
    const r2 = await core.executeTask(t2, { now: new Date('2026-12-06T15:50:00.000Z') });
    assert.equal(r2.outcome, 'rate_limited');
    const rec = core.recoverRateLimitedTasks(new Date('2026-12-06T16:05:00.000Z'));
    assert.equal(rec.resetChats, 2);
    assert.equal(rec.requeuedTasks, 1);
    return 'fallback to local-llm + quota reset recovery verified';
  });
} finally {
  await browserManager.closeAll();
  db.close();
  server.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

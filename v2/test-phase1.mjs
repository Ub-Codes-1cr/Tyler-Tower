// Tyler Tower v2 — Phase 1 Verification Suite
// Tests SQLite schema, Google Drive path guard, safety gates, importer (md/json/csv/txt),
// mega-task chunking (<= 120m), dry-run isolation, quick-wins-first + deadline promotion,
// append-only state_logs, daemon skeleton, and morning summary.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadV2Config, ROOT } from './config.mjs';
import { applyActiveRoster, assertSafeDbPath, getActiveRoster, openDatabase, setActiveRoster } from './db.mjs';
import { importFromFiles } from './importer.mjs';
import { getOrderedQueue, getQueueStats, peekNextTask, transitionTask } from './queue.mjs';
import { evaluateSafetyGate, softDeleteToTrash } from './safety.mjs';
import { TylerDaemon } from './daemon.mjs';
import { buildMorningSummary, formatMorningSummary } from './summary.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tyler-v2-p1-'));
const dbPath = path.join(tmpDir, 'test.db');
const trashDir = path.join(tmpDir, 'trash');
const results = [];

async function check(name, fn) {
  try {
    const detail = await fn();
    results.push({ ok: true, name, detail });
    console.log(`✓ ${name}${detail ? ' — ' + detail : ''}`);
  } catch (err) {
    results.push({ ok: false, name, err });
    console.error(`✗ ${name} — ${err.stack || err.message}`);
    process.exitCode = 1;
  }
}

try {
  // 1. Google Drive guard
  check('db: refuses Google Drive / cloud-synced DB paths', () => {
    assert.throws(
      () => assertSafeDbPath('C:\\Users\\syedu\\Google Drive\\Tyler\\tower.db'),
      /Refusing to open live SQLite DB/
    );
    assert.doesNotThrow(() => assertSafeDbPath(dbPath));
    return 'cloud-sync guard active';
  });

  // 2. Schema + seeding
  const cfg = loadV2Config({ dbPath, trashDir });
  const { db } = openDatabase({ cfg });

  check('db: schema tables, WAL mode, agents and chat_connections seeded', () => {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((r) => r.name);
    for (const req of [
      'tasks', 'agents', 'chat_connections', 'skills',
      'runs', 'approvals', 'daily_stats', 'state_logs', 'settings',
    ]) {
      assert.ok(tables.includes(req), `missing table ${req}`);
    }
    const mode = db.prepare('PRAGMA journal_mode').get().journal_mode;
    assert.equal(mode.toLowerCase(), 'wal');
    const agentCount = db.prepare('SELECT COUNT(*) AS c FROM agents').get().c;
    assert.equal(agentCount, 35);
    const firstChat = db
      .prepare('SELECT id FROM chat_connections ORDER BY onboarding_order ASC LIMIT 1')
      .get();
    assert.equal(firstChat.id, 'instinct');
    return `${tables.length} tables · WAL · ${agentCount} agents · #1 chat=${firstChat.id}`;
  });

  // 3. Safety gates + soft delete
  check('safety: two hard gates configured and soft-delete moves to trash', () => {
    assert.deepEqual(cfg.safetyGates, ['spend_money', 'permanent_delete']);
    assert.equal(evaluateSafetyGate({ text: 'Pay $500 Meta ads invoice', gates: cfg.safetyGates }).gateType, 'spend_money');
    assert.equal(evaluateSafetyGate({ text: 'Permanently delete old archive', gates: cfg.safetyGates }).gateType, 'permanent_delete');
    assert.equal(evaluateSafetyGate({ text: 'Edit proposal.md and commit', gates: cfg.safetyGates }).requiresApproval, false);

    const sampleFile = path.join(tmpDir, 'temp-note.txt');
    fs.writeFileSync(sampleFile, 'hello');
    const moved = softDeleteToTrash(sampleFile, { trashDir, db, actor: 'test' });
    assert.equal(moved.ok, true);
    assert.equal(fs.existsSync(sampleFile), false);
    assert.equal(fs.existsSync(moved.to), true);
    return 'gates enforced · soft delete moved file to trash';
  });

  // 4. Importer fixtures (for test only)
  const mainsMd = path.join(tmpDir, '2026-mains.md');
  fs.writeFileSync(mainsMd, [
    '# 2026 Mains',
    '- [x] Already finished item (should skip)',
    '- [ ] Ship landing page refresh (~5h) [div:marketing] [p:high]',
    '- [ ] Renew GST filing compliance check (20m) [div:fin]',
    '',
    '## Completed',
    '- [ ] Should also skip under Completed heading',
  ].join('\n'));

  const itchTxt = path.join(tmpDir, 'itch-problems.txt');
  fs.writeFileSync(itchTxt, [
    '# Itch problems list',
    'Fix slow search index in CLI (15m) #ops',
    'Clean up duplicate leads CSV export (40m) #sales @enzo',
  ].join('\n'));

  const backlogJson = path.join(tmpDir, 'project-backlog.json');
  fs.writeFileSync(backlogJson, JSON.stringify({
    tasks: [
      {
        id: 'proj_mega_1',
        title: 'Build client onboarding deck',
        division: 'delivery',
        estimated_minutes: 90,
        priority: 60,
        subtasks: [
          { title: 'Outline slides', estimated_minutes: 30 },
          { title: 'Draft metrics & visuals', estimated_minutes: 150 },
        ],
      },
      {
        id: 'proj_done_1',
        title: 'Already done JSON item',
        done: true,
      },
    ],
  }));

  const backlogCsv = path.join(tmpDir, 'extra-backlog.csv');
  fs.writeFileSync(backlogCsv, [
    'title,division,estimated_minutes,priority,deadline',
    '"Triage VIP client thread",emails,10,90,2026-12-08',
  ].join('\n'));

  check('importer: dry-run parses all formats & chunks without DB writes', () => {
    const beforeTasks = db.prepare('SELECT COUNT(*) AS c FROM tasks').get().c;
    const beforeLogs = db.prepare('SELECT COUNT(*) AS c FROM state_logs').get().c;
    const dry = importFromFiles(db, [mainsMd, itchTxt, backlogJson, backlogCsv], {
      dryRun: true,
      cfg,
      now: new Date('2026-12-06T21:00:00+05:30'),
    });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.rawCount, 6);
    assert.equal(dry.splitMegaTasks, 2); // 5h main -> 3 chunks; proj_mega_1 -> 1 + 2 = 3 chunks
    assert.equal(dry.importedLeafTasks, 10);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM tasks').get().c, beforeTasks);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM state_logs').get().c, beforeLogs);
    return `dry-run: ${dry.rawCount} raw -> ${dry.splitMegaTasks} split -> ${dry.importedLeafTasks} leaf (0 DB writes)`;
  });

  check('importer: live import persists chunks <= 120m, skips dupes on re-run', () => {
    const first = importFromFiles(db, [mainsMd, itchTxt, backlogJson, backlogCsv], {
      dryRun: false,
      cfg,
      now: new Date('2026-12-06T21:00:00+05:30'),
    });
    assert.equal(first.importedLeafTasks, 10);
    const over120 = db.prepare("SELECT COUNT(*) AS c FROM tasks WHERE state != 'split' AND estimated_minutes > 120").get().c;
    assert.equal(over120, 0);

    const second = importFromFiles(db, [mainsMd, itchTxt, backlogJson, backlogCsv], {
      dryRun: false,
      cfg,
    });
    assert.equal(second.importedLeafTasks, 0);
    assert.equal(second.skippedExisting, 6);
    return '10 leaf tasks persisted · all chunks <= 120m · idempotent re-import';
  });

  check('queue: quick wins run first on Dec 6, and Dec 31 mains promote before deadline', () => {
    const dec6 = new Date('2026-12-06T21:00:00+05:30');
    const qDec6 = getOrderedQueue(db, { now: dec6 });
    // First item on Dec 6: Triage VIP client thread (10m, due 2026-12-08 -> slack ~38h <= 72h -> CRITICAL_DEADLINE)
    assert.equal(qDec6[0].queue_tier, 'CRITICAL_DEADLINE');
    assert.equal(qDec6[0].title, 'Triage VIP client thread');
    // Next items: quick wins (15m itch problem, 20m GST check, 30m outline slides, 40m CSV cleanup)
    assert.equal(qDec6[1].queue_tier, 'QUICK_WIN');
    assert.equal(qDec6[1].estimated_minutes, 15);
    assert.equal(qDec6[2].queue_tier, 'QUICK_WIN');
    assert.equal(qDec6[2].estimated_minutes, 20);

    // On Dec 29, 2026-12-31 mains (with ~48h left) must promote to CRITICAL_DEADLINE ahead of non-deadline quick wins
    const dec29 = new Date('2026-12-29T21:00:00+05:30');
    const qDec29 = getOrderedQueue(db, { now: dec29 });
    const mainsChunks = qDec29.filter((t) => t.source_list === '2026-mains');
    assert.ok(mainsChunks.length >= 4);
    assert.ok(mainsChunks.every((t) => t.queue_tier === 'CRITICAL_DEADLINE'));
    return 'CRITICAL_DEADLINE + QUICK_WIN tiers verified for Dec 6 and Dec 29';
  });

  await check('queue + daemon: transitions append to state_logs and daemon --dry-run ticks cleanly', async () => {
    const daemon = new TylerDaemon({ db, cfg, dryRun: true });
    daemon.start();
    const tick = await daemon.tick(new Date('2026-12-06T21:05:00+05:30'));
    assert.equal(tick.action, 'dry_run_would_dispatch');
    assert.equal(tick.chatCandidate.id, 'instinct');

    const top = peekNextTask(db, { now: new Date('2026-12-06T21:05:00+05:30') });
    transitionTask(db, top.id, 'in_progress', { actor: 'test' });
    transitionTask(db, top.id, 'done', { actor: 'test', resultArtifactLink: 'gs://ub-artifacts/test.md' });

    const stats = getQueueStats(db);
    assert.equal(stats.doneCount, 1);
    assert.equal(stats.progressLabel, 'Tasks done: 1 of 500');

    const summary = buildMorningSummary(db, { cfg });
    const text = formatMorningSummary(summary);
    assert.match(text, /Tasks done: 1 of 500/);
    await daemon.stop('test_complete');
    return `${stats.progressLabel} · morning summary generated`;
  });

  check('real-data: 49/102/500 import, 20+10 itch slots, 25 active roster editable in settings', () => {
    const db2Path = path.join(tmpDir, 'real-check.db');
    const cfg2 = loadV2Config({ dbPath: db2Path, trashDir });
    const { db: db2 } = openDatabase({ cfg: cfg2 });
    try {
      const rosterDoc = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'roster-25.json'), 'utf8'));
      const applied = applyActiveRoster(db2, rosterDoc, { actor: 'test' });
      assert.equal(applied.activeIds.length, 25);
      assert.equal(applied.benchedIds.length, 10);

      const res = importFromFiles(db2, [
        path.join(ROOT, 'data', 'tyler-tasks-import.json'),
        path.join(ROOT, 'data', 'itch-problems.json'),
      ], { dryRun: false, cfg: cfg2, now: new Date('2026-12-06T21:15:00+05:30') });

      assert.equal(res.mainsCount, 49);
      assert.equal(res.subtasksCount, 102);
      assert.equal(res.microTasksCount, 500);
      assert.equal(res.importedLeafTasks, 500);
      assert.equal(res.itch.totalSlots, 30);
      assert.equal(res.itch.populated, 20);
      assert.equal(res.itch.emptySlots, 10);

      // Verify zero benched agents assigned
      const benchedAssigned = db2.prepare(`
        SELECT COUNT(*) AS c FROM tasks t
        JOIN agents a ON a.id = t.assigned_agent
        WHERE a.is_active = 0
      `).get().c;
      assert.equal(benchedAssigned, 0);

      // Verify roster is editable in settings
      const updated = setActiveRoster(db2, [...applied.activeIds, 'ada'], 'test-settings');
      assert.equal(updated.activeIds.length, 26);
      assert.equal(getActiveRoster(db2).activeIds.includes('ada'), true);
      return '49 mains · 102 subtasks · 500 micro-tasks · 20+10 itch · 25 active editable';
    } finally {
      db2.close();
    }
  });

  db.close();
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

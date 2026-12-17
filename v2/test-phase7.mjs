// Tyler Tower v2 — Phase 7 Verification Suite
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadV2Config } from './config.mjs';
import { openDatabase } from './db.mjs';
import { flushGlanceQueue, GLANCE_LABEL } from './glance360.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tyler-v2-p7-'));
const dbPath = path.join(tmpDir, 'phase7.db');
const cfg = loadV2Config({ dbPath, dataDir: tmpDir });
const { db } = openDatabase({ cfg });

try {
  // Simulate Dec 6 done task and a previous pushed row on Dec 4 so Dec 5 + Dec 6 are missed while laptop was off!
  db.prepare(`
    INSERT INTO daily_stats (stat_date, tasks_completed, tasks_failed, tasks_in_flight, per_division_counts, hours_worked, pushed_to_glance, pushed_at, created_at)
    VALUES ('2026-12-04', 3, 0, 0, '{"ops":3}', 1.5, 1, '2026-12-05T00:00:00+05:30', '2026-12-05T00:00:00+05:30')
  `).run();

  db.prepare(`
    INSERT INTO tasks (id, title, source_list, division, assigned_agent, state, priority, estimated_minutes, created_at, finished_at)
    VALUES ('g-1', 'Done on Dec 6 IST', '2026-mains', 'ops', 'olead', 'done', 80, 30, '2026-12-06T09:00:00+05:30', '2026-12-06T14:00:00+05:30')
  `).run();

  // At 12:00 AM IST on Dec 7, laptop boots -> Dec 5 and Dec 6 are both missed & queued
  const midnightDec7 = new Date('2026-12-07T00:01:00+05:30');
  const dry = await flushGlanceQueue(db, { now: midnightDec7, dryRun: true });
  assert.equal(dry.label, GLANCE_LABEL);
  assert.equal(dry.queuedCount, 2); // 2026-12-05 and 2026-12-06
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM daily_stats WHERE pushed_to_glance = 0').get().c, 0);

  const sent = [];
  const live = await flushGlanceQueue(db, {
    now: midnightDec7,
    dryRun: false,
    transport: async (payload) => { sent.push(payload); },
  });
  assert.equal(live.queuedCount, 2);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].statDate, '2026-12-05');
  assert.equal(sent[1].statDate, '2026-12-06');
  assert.equal(sent[1].tasksCompleted, 1);
  assert.equal(sent[1].perDivisionCounts.ops, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM daily_stats WHERE pushed_to_glance = 1').get().c, 3);
  console.log('✓ glance360: 12 AM IST nightly push + missed-day catch-up queue verified');
} finally {
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

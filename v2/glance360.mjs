// Tyler Tower v2 — Glance 360 Nightly Push & Catch-Up Queue (Phase 7)
// Pushes once per day at 12:00 AM IST (for yesterday's IST date: 1 day behind by design).
// If the laptop was off and days were missed, queues all unsent days and flushes when back.
// Ships with --dry-run mode.
import { pathToFileURL } from 'node:url';
import { loadV2Config } from './config.mjs';
import { appendLog, getSetting, nowIso, openDatabase, setSetting } from './db.mjs';
import { getIstDateString } from './summary.mjs';

export const GLANCE_LABEL = '1 day behind by design';

export function shiftIstDate(istDateStr, deltaDays) {
  const base = new Date(`${istDateStr}T12:00:00+05:30`);
  base.setUTCDate(base.getUTCDate() + deltaDays);
  return getIstDateString(base);
}

export function listDateRange(startDateStr, endDateStr) {
  const out = [];
  let cur = startDateStr;
  let guard = 0;
  while (cur <= endDateStr && guard++ < 90) {
    out.push(cur);
    cur = shiftIstDate(cur, 1);
  }
  return out;
}

export function computeDailyStatForIstDate(db, istDateStr) {
  const startUtc = new Date(`${istDateStr}T00:00:00+05:30`).toISOString();
  const endUtc = new Date(`${istDateStr}T23:59:59.999+05:30`).toISOString();

  const completed = db.prepare(`
    SELECT COUNT(*) AS c FROM tasks
    WHERE state = 'done' AND finished_at >= ? AND finished_at <= ?
  `).get(startUtc, endUtc).c;

  const failed = db.prepare(`
    SELECT COUNT(*) AS c FROM tasks
    WHERE state = 'failed' AND finished_at >= ? AND finished_at <= ?
  `).get(startUtc, endUtc).c;

  const inFlight = db.prepare(`
    SELECT COUNT(*) AS c FROM tasks
    WHERE state IN ('in_progress', 'waiting_approval', 'rate_limited')
  `).get().c;

  const divRows = db.prepare(`
    SELECT division, COUNT(*) AS c FROM tasks
    WHERE state = 'done' AND finished_at >= ? AND finished_at <= ?
    GROUP BY division
  `).all(startUtc, endUtc);
  const perDivision = Object.fromEntries(divRows.map((r) => [r.division, r.c]));

  const runMinutes = db.prepare(`
    SELECT COALESCE(SUM((julianday(ended_at) - julianday(started_at)) * 24.0), 0) AS hrs
    FROM runs
    WHERE started_at >= ? AND started_at <= ? AND ended_at IS NOT NULL
  `).get(startUtc, endUtc).hrs;

  const estMinutes = db.prepare(`
    SELECT COALESCE(SUM(estimated_minutes), 0) / 60.0 AS hrs
    FROM tasks
    WHERE state = 'done' AND finished_at >= ? AND finished_at <= ?
  `).get(startUtc, endUtc).hrs;

  const hoursWorked = Math.round(Math.max(runMinutes || 0, estMinutes || 0) * 100) / 100;

  return {
    stat_date: istDateStr,
    tasks_completed: completed,
    tasks_failed: failed,
    tasks_in_flight: inFlight,
    per_division_counts: perDivision,
    hours_worked: hoursWorked,
  };
}

export function queueMissingGlanceDays(db, { now = new Date(), dryRun = false } = {}) {
  const todayIst = getIstDateString(now);
  const yesterdayIst = shiftIstDate(todayIst, -1);

  const lastRow = db.prepare('SELECT stat_date FROM daily_stats ORDER BY stat_date DESC LIMIT 1').get();
  let startDate = yesterdayIst;
  if (lastRow?.stat_date && lastRow.stat_date < yesterdayIst) {
    startDate = shiftIstDate(lastRow.stat_date, 1);
  } else if (lastRow?.stat_date === yesterdayIst) {
    return { queuedDays: [], yesterdayIst };
  }

  const dates = listDateRange(startDate, yesterdayIst);
  const queuedDays = [];

  for (const d of dates) {
    const existing = db.prepare('SELECT stat_date FROM daily_stats WHERE stat_date = ?').get(d);
    if (existing) continue;
    const stat = computeDailyStatForIstDate(db, d);
    queuedDays.push(stat);
    if (!dryRun) {
      db.prepare(`
        INSERT INTO daily_stats (
          stat_date, tasks_completed, tasks_failed, tasks_in_flight,
          per_division_counts, hours_worked, pushed_to_glance, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 0, ?)
      `).run(
        stat.stat_date,
        stat.tasks_completed,
        stat.tasks_failed,
        stat.tasks_in_flight,
        JSON.stringify(stat.per_division_counts),
        stat.hours_worked,
        nowIso(now)
      );
      appendLog(db, {
        entityType: 'daily_stat',
        entityId: stat.stat_date,
        event: 'glance_day_queued',
        actor: 'glance360',
        detail: stat,
        ts: nowIso(now),
      });
    }
  }

  return { queuedDays, yesterdayIst };
}

export function getGlanceConfig(db) {
  const fromDb = db ? getSetting(db, 'glance360_config', {}) : {};
  return {
    url: process.env.GLANCE_360_URL || fromDb.url || '',
    token: process.env.GLANCE_360_TOKEN || fromDb.token || '',
    ingestToken: process.env.GLANCE_INGEST_TOKEN || process.env.GLANCE_360_TOKEN || '',
    label: GLANCE_LABEL,
  };
}

export function recordGlanceTaskCompletion(db, task, ts = nowIso()) {
  const istDate = getIstDateString(new Date(ts));
  const stat = computeDailyStatForIstDate(db, istDate);
  db.prepare(`
    INSERT INTO daily_stats (
      stat_date, tasks_completed, tasks_failed, tasks_in_flight,
      per_division_counts, hours_worked, pushed_to_glance, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, 0, ?)
    ON CONFLICT(stat_date) DO UPDATE SET
      tasks_completed = excluded.tasks_completed,
      tasks_failed = excluded.tasks_failed,
      tasks_in_flight = excluded.tasks_in_flight,
      per_division_counts = excluded.per_division_counts,
      hours_worked = excluded.hours_worked,
      pushed_to_glance = 0
  `).run(
    stat.stat_date,
    stat.tasks_completed,
    stat.tasks_failed,
    stat.tasks_in_flight,
    JSON.stringify(stat.per_division_counts),
    stat.hours_worked,
    ts
  );
  appendLog(db, {
    entityType: 'glance_feed',
    entityId: String(task?.id || istDate),
    event: 'glance_feed_event',
    actor: 'glance360',
    detail: {
      taskId: task?.id || null,
      title: task?.title || 'Task completed',
      division: task?.division || 'ops',
      statDate: istDate,
      tasksCompleted: stat.tasks_completed,
    },
    ts,
  });
  return stat;
}

export function ingestGlanceEvent(db, payload, actor = 'glance-ingest') {
  const ts = nowIso();
  const entityId = String(payload?.id || payload?.statDate || `ingest-${Date.now()}`);
  appendLog(db, {
    entityType: 'glance_ingest',
    entityId,
    event: 'glance_ingest',
    actor,
    detail: payload || {},
    ts,
  });
  return db.prepare('SELECT * FROM state_logs WHERE id = last_insert_rowid()').get();
}

export function buildGlanceDryRunPayload(db, now = new Date()) {
  const todayIst = getIstDateString(now);
  const yesterdayIst = shiftIstDate(todayIst, -1);
  const row = db.prepare('SELECT * FROM daily_stats WHERE stat_date = ?').get(yesterdayIst)
    || db.prepare('SELECT * FROM daily_stats ORDER BY stat_date DESC LIMIT 1').get();
  if (row) {
    return {
      statDate: row.stat_date,
      label: GLANCE_LABEL,
      tasksCompleted: row.tasks_completed,
      tasksFailed: row.tasks_failed,
      tasksInFlight: row.tasks_in_flight,
      perDivisionCounts: JSON.parse(row.per_division_counts || '{}'),
      hoursWorked: row.hours_worked,
    };
  }
  const stat = computeDailyStatForIstDate(db, yesterdayIst);
  return {
    statDate: stat.stat_date,
    label: GLANCE_LABEL,
    tasksCompleted: stat.tasks_completed,
    tasksFailed: stat.tasks_failed,
    tasksInFlight: stat.tasks_in_flight,
    perDivisionCounts: stat.per_division_counts,
    hoursWorked: stat.hours_worked,
  };
}

export async function flushGlanceQueue(db, {
  now = new Date(),
  dryRun = false,
  transport = null,
} = {}) {
  const queued = queueMissingGlanceDays(db, { now, dryRun });
  const pendingRows = db.prepare(`
    SELECT * FROM daily_stats
    WHERE pushed_to_glance = 0
    ORDER BY stat_date ASC
  `).all();

  const itemsToSend = dryRun && pendingRows.length === 0
    ? queued.queuedDays.map((s) => ({ ...s, per_division_counts: JSON.stringify(s.per_division_counts) }))
    : pendingRows;

  const gcfg = getGlanceConfig(db);
  const results = [];

  for (const row of itemsToSend) {
    const payload = {
      statDate: row.stat_date,
      label: GLANCE_LABEL,
      tasksCompleted: row.tasks_completed,
      tasksFailed: row.tasks_failed,
      tasksInFlight: row.tasks_in_flight,
      perDivisionCounts: JSON.parse(row.per_division_counts || '{}'),
      hoursWorked: row.hours_worked,
    };

    if (dryRun) {
      results.push({ statDate: row.stat_date, action: 'dry_run_would_push', payload });
      continue;
    }

    if (!transport && !gcfg.url) {
      results.push({ statDate: row.stat_date, action: 'queued_waiting_endpoint', payload });
      continue;
    }

    try {
      if (transport) {
        await transport(payload);
      } else {
        const headers = { 'content-type': 'application/json' };
        if (gcfg.token) headers.authorization = `Bearer ${gcfg.token}`;
        const res = await fetch(gcfg.url, {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
        });
        if (!res.ok) throw new Error(`Glance 360 HTTP ${res.status}`);
      }

      const pushedAt = nowIso(now);
      db.prepare(`UPDATE daily_stats SET pushed_to_glance = 1, pushed_at = ? WHERE stat_date = ?`)
        .run(pushedAt, row.stat_date);
      appendLog(db, {
        entityType: 'daily_stat',
        entityId: row.stat_date,
        event: 'glance_pushed',
        actor: 'glance360',
        detail: payload,
        ts: pushedAt,
      });
      results.push({ statDate: row.stat_date, action: 'pushed', pushedAt });
    } catch (err) {
      appendLog(db, {
        entityType: 'daily_stat',
        entityId: row.stat_date,
        event: 'glance_push_failed_queued',
        actor: 'glance360',
        detail: { error: err.message },
        ts: nowIso(now),
      });
      results.push({ statDate: row.stat_date, action: 'retry_later', error: err.message });
    }
  }

  return {
    dryRun,
    label: GLANCE_LABEL,
    yesterdayIst: queued.yesterdayIst,
    queuedCount: itemsToSend.length,
    results,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes('--dry-run');
  const cmd = argv[0] || 'status';
  const cfg = loadV2Config();
  const { db } = openDatabase({ cfg });
  try {
    if (cmd === 'config') {
      const urlIdx = argv.indexOf('--url');
      const url = urlIdx >= 0 ? argv[urlIdx + 1] : '';
      setSetting(db, 'glance360_config', { url }, 'cli');
      console.log('Saved glance360_config:', url);
    } else if (cmd === 'push') {
      console.log(JSON.stringify(await flushGlanceQueue(db, { dryRun }), null, 2));
    } else {
      const rows = db.prepare('SELECT * FROM daily_stats ORDER BY stat_date DESC LIMIT 14').all();
      console.log(JSON.stringify({ label: GLANCE_LABEL, config: getGlanceConfig(db), rows }, null, 2));
    }
  } finally {
    db.close();
  }
}

// Tyler Tower v2 — Morning Summary & Night-Shift Digest
import { getOrderedQueue, getQueueStats } from './queue.mjs';

export function getIstDateString(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${map.year}-${map.month}-${map.day}`;
}

export function getIstHour(date = new Date()) {
  const hourStr = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    hour12: false,
  }).format(date);
  return Number(hourStr) % 24;
}

export function isNightShiftIst(date = new Date()) {
  const h = getIstHour(date);
  return h >= 0 && h < 6;
}

export function buildMorningSummary(db, {
  sinceIso = null,
  now = new Date(),
  cfg = {},
} = {}) {
  const since = sinceIso || new Date(now.getTime() - 12 * 3600 * 1000).toISOString();
  const istDate = getIstDateString(now);

  const logs = db.prepare(`
    SELECT * FROM state_logs
    WHERE ts >= ?
    ORDER BY ts ASC
  `).all(since);

  const completedInWindow = logs.filter((l) => l.entity_type === 'task' && l.to_state === 'done');
  const failedInWindow = logs.filter((l) => l.entity_type === 'task' && l.to_state === 'failed');
  const rateLimitedTasks = db.prepare(`SELECT id, title, division, assigned_agent FROM tasks WHERE state = 'rate_limited'`).all();
  const pendingApprovals = db.prepare(`SELECT id, task_id, gate_type, payload_summary, created_at FROM approvals WHERE state = 'pending'`).all();
  const chats = db.prepare(`SELECT id, service, quota_state, daily_usage, health, enabled FROM chat_connections ORDER BY onboarding_order ASC`).all();
  const stats = getQueueStats(db, { now, ...cfg });
  const nextUp = getOrderedQueue(db, { now, limit: 5, ...cfg });

  return {
    generatedAt: now.toISOString(),
    istDate,
    windowStart: since,
    progressLabel: stats.progressLabel,
    stats,
    overnight: {
      eventsLogged: logs.length,
      completedCount: completedInWindow.length,
      failedCount: failedInWindow.length,
      slippedRateLimited: rateLimitedTasks,
      pendingApprovals,
    },
    chats,
    nextUp: nextUp.map((t) => ({
      rank: t.queue_rank,
      tier: t.queue_tier,
      id: t.id,
      title: t.title,
      division: t.division,
      agent: t.assigned_agent,
      estimatedMinutes: t.estimated_minutes,
      deadline: t.deadline,
    })),
  };
}

export function formatMorningSummary(summary) {
  const lines = [
    `=== Tyler Tower Morning Summary (${summary.istDate} IST) ===`,
    `Progress: ${summary.progressLabel} (${summary.stats.totalLeafTasks} active tasks in DB, ${summary.stats.totalEstimatedHours}h est.)`,
    `Window since ${summary.windowStart}: ${summary.overnight.completedCount} done, ${summary.overnight.failedCount} failed, ${summary.overnight.eventsLogged} log events`,
    `Waiting approval: ${summary.overnight.pendingApprovals.length} | Slipped (rate-limited): ${summary.overnight.slippedRateLimited.length}`,
  ];
  if (summary.nextUp.length) {
    lines.push('Next in queue:');
    for (const t of summary.nextUp) {
      lines.push(`  #${t.rank} [${t.tier}] (${t.estimatedMinutes}m, ${t.division}/${t.agent}) ${t.title}`);
    }
  }
  return lines.join('\n');
}

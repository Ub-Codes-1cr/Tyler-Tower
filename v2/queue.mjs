// Tyler Tower v2 — Quick-Wins-First & Deadline-Safe Queue Engine
import {
  DEFAULT_CHALLENGE_TARGET,
  DEFAULT_DEADLINE_BUFFER_HOURS,
  DEFAULT_QUICK_WIN_MINUTES,
} from './config.mjs';
import { appendLog, nowIso, withTransaction } from './db.mjs';
import { recordGlanceTaskCompletion } from './glance360.mjs';

export const QUEUE_TIERS = {
  CRITICAL_DEADLINE: 0,
  QUICK_WIN: 1,
  DEADLINE_SCHEDULED: 2,
  BACKLOG: 3,
};

export const VALID_STATES = new Set([
  'split',
  'queued',
  'in_progress',
  'waiting_approval',
  'rate_limited',
  'blocked',
  'done',
  'failed',
  'cancelled',
]);

export function classifyQueueItem(task, {
  now = new Date(),
  quickWinMinutes = DEFAULT_QUICK_WIN_MINUTES,
  deadlineBufferHours = DEFAULT_DEADLINE_BUFFER_HOURS,
} = {}) {
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  const est = Math.max(1, Number(task.estimated_minutes) || 30);
  const deadlineMs = task.deadline ? Date.parse(task.deadline) : NaN;
  const hasDeadline = Number.isFinite(deadlineMs);

  let hoursToDeadline = null;
  let slackHours = null;
  if (hasDeadline) {
    hoursToDeadline = (deadlineMs - nowMs) / 3600000;
    slackHours = hoursToDeadline - est / 60;
  }

  if (hasDeadline && slackHours <= deadlineBufferHours) {
    return {
      tier: 'CRITICAL_DEADLINE',
      tierRank: QUEUE_TIERS.CRITICAL_DEADLINE,
      deadlineMs,
      slackHours,
      reason: slackHours <= 0
        ? 'Overdue / past deadline buffer'
        : `Deadline within ${Math.ceil(slackHours)}h slack`,
    };
  }

  if (est <= quickWinMinutes) {
    return {
      tier: 'QUICK_WIN',
      tierRank: QUEUE_TIERS.QUICK_WIN,
      deadlineMs: hasDeadline ? deadlineMs : Infinity,
      slackHours,
      reason: `Quick win (${est}m <= ${quickWinMinutes}m)${hasDeadline ? ' + deadline' : ''}`,
    };
  }

  if (hasDeadline) {
    return {
      tier: 'DEADLINE_SCHEDULED',
      tierRank: QUEUE_TIERS.DEADLINE_SCHEDULED,
      deadlineMs,
      slackHours,
      reason: `Deadline scheduled (${task.deadline.slice(0, 10)}, ${est}m)`,
    };
  }

  return {
    tier: 'BACKLOG',
    tierRank: QUEUE_TIERS.BACKLOG,
    deadlineMs: Infinity,
    slackHours: null,
    reason: `Backlog (${est}m, priority ${task.priority ?? 50})`,
  };
}

export function sortQueueTasks(tasks, opts = {}) {
  const enriched = tasks.map((task) => ({
    ...task,
    _q: classifyQueueItem(task, opts),
  }));

  enriched.sort((a, b) => {
    const qa = a._q;
    const qb = b._q;
    if (qa.tierRank !== qb.tierRank) return qa.tierRank - qb.tierRank;

    if (qa.tierRank === QUEUE_TIERS.CRITICAL_DEADLINE || qa.tierRank === QUEUE_TIERS.DEADLINE_SCHEDULED) {
      if (qa.deadlineMs !== qb.deadlineMs) return qa.deadlineMs - qb.deadlineMs;
      if ((b.priority ?? 50) !== (a.priority ?? 50)) return (b.priority ?? 50) - (a.priority ?? 50);
      if ((a.estimated_minutes ?? 30) !== (b.estimated_minutes ?? 30)) {
        return (a.estimated_minutes ?? 30) - (b.estimated_minutes ?? 30);
      }
    } else if (qa.tierRank === QUEUE_TIERS.QUICK_WIN) {
      if ((a.estimated_minutes ?? 30) !== (b.estimated_minutes ?? 30)) {
        return (a.estimated_minutes ?? 30) - (b.estimated_minutes ?? 30);
      }
      if (qa.deadlineMs !== qb.deadlineMs) return qa.deadlineMs - qb.deadlineMs;
      if ((b.priority ?? 50) !== (a.priority ?? 50)) return (b.priority ?? 50) - (a.priority ?? 50);
    } else {
      if ((a.estimated_minutes ?? 30) !== (b.estimated_minutes ?? 30)) {
        return (a.estimated_minutes ?? 30) - (b.estimated_minutes ?? 30);
      }
      if ((b.priority ?? 50) !== (a.priority ?? 50)) return (b.priority ?? 50) - (a.priority ?? 50);
    }

    const ca = Date.parse(a.created_at || 0) || 0;
    const cb = Date.parse(b.created_at || 0) || 0;
    if (ca !== cb) return ca - cb;
    return String(a.id).localeCompare(String(b.id));
  });

  return enriched.map((item, idx) => {
    const { _q, ...task } = item;
    return {
      ...task,
      queue_rank: idx + 1,
      queue_tier: _q.tier,
      queue_reason: _q.reason,
      slack_hours: _q.slackHours === null ? null : Math.round(_q.slackHours * 10) / 10,
    };
  });
}

export function getOrderedQueue(db, {
  states = ['queued'],
  division = null,
  sourceList = null,
  agentId = null,
  limit = null,
  now = new Date(),
  quickWinMinutes = DEFAULT_QUICK_WIN_MINUTES,
  deadlineBufferHours = DEFAULT_DEADLINE_BUFFER_HOURS,
} = {}) {
  const placeholders = states.map(() => '?').join(', ');
  const where = [`state IN (${placeholders})`];
  const params = [...states];

  if (division) {
    where.push('division = ?');
    params.push(division);
  }
  if (sourceList) {
    where.push('source_list = ?');
    params.push(sourceList);
  }
  if (agentId) {
    where.push('assigned_agent = ?');
    params.push(agentId);
  }

  const rows = db.prepare(`SELECT * FROM tasks WHERE ${where.join(' AND ')}`).all(...params);
  const sorted = sortQueueTasks(rows, { now, quickWinMinutes, deadlineBufferHours });
  return limit ? sorted.slice(0, limit) : sorted;
}

export function peekNextTask(db, opts = {}) {
  const list = getOrderedQueue(db, { ...opts, limit: 1 });
  return list[0] || null;
}

export function transitionTask(db, taskId, toState, {
  actor = 'daemon',
  event = 'state_changed',
  detail = {},
  errorMessage = undefined,
  resultArtifactLink = undefined,
  ts = nowIso(),
} = {}) {
  if (!VALID_STATES.has(toState)) {
    throw new Error(`Invalid task state: ${toState}`);
  }

  return withTransaction(db, () => {
    const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const fromState = task.state;

    const startedAt = toState === 'in_progress' && !task.started_at ? ts : task.started_at;
    const finishedAt = ['done', 'failed', 'cancelled'].includes(toState) ? ts : task.finished_at;
    const nextErr = errorMessage !== undefined ? errorMessage : task.error_message;
    const nextArtifact = resultArtifactLink !== undefined ? resultArtifactLink : task.result_artifact_link;

    db.prepare(`
      UPDATE tasks
      SET state = ?, started_at = ?, finished_at = ?, error_message = ?, result_artifact_link = ?
      WHERE id = ?
    `).run(toState, startedAt, finishedAt, nextErr, nextArtifact, taskId);

    if (task.assigned_agent) {
      if (toState === 'in_progress') {
        db.prepare('UPDATE agents SET current_task_id = ?, updated_at = ? WHERE id = ?')
          .run(taskId, ts, task.assigned_agent);
      } else if (['done', 'failed', 'cancelled', 'queued', 'rate_limited', 'waiting_approval'].includes(toState)) {
        db.prepare(`
          UPDATE agents
          SET current_task_id = CASE WHEN current_task_id = ? THEN NULL ELSE current_task_id END,
              lifetime_completed = lifetime_completed + ?,
              lifetime_failed = lifetime_failed + ?,
              updated_at = ?
          WHERE id = ?
        `).run(
          taskId,
          toState === 'done' && fromState !== 'done' ? 1 : 0,
          toState === 'failed' && fromState !== 'failed' ? 1 : 0,
          ts,
          task.assigned_agent
        );
      }
    }

    appendLog(db, {
      entityType: 'task',
      entityId: taskId,
      event,
      fromState,
      toState,
      actor,
      detail: { title: task.title, division: task.division, ...detail },
      ts,
    });

    if (detail?.cascade !== false) {
      // Downward cascade: completing a main/subtask marks its incomplete descendants done
      if (toState === 'done') {
        const markChildrenDone = (parentId) => {
          const children = db.prepare('SELECT id, state, assigned_agent, title, division FROM tasks WHERE chunk_parent = ?').all(parentId);
          for (const ch of children) {
            if (ch.state !== 'done') {
              db.prepare('UPDATE tasks SET state = ?, finished_at = ? WHERE id = ?').run('done', ts, ch.id);
              if (ch.assigned_agent) {
                db.prepare(`
                  UPDATE agents
                  SET current_task_id = CASE WHEN current_task_id = ? THEN NULL ELSE current_task_id END,
                      lifetime_completed = lifetime_completed + 1,
                      updated_at = ?
                  WHERE id = ?
                `).run(ch.id, ts, ch.assigned_agent);
              }
              appendLog(db, {
                entityType: 'task',
                entityId: ch.id,
                event: 'cascade_done_down',
                fromState: ch.state,
                toState: 'done',
                actor,
                detail: { parentId, title: ch.title, division: ch.division },
                ts,
              });
            }
            markChildrenDone(ch.id);
          }
        };
        markChildrenDone(taskId);

        // Upward cascade: if all siblings under chunk_parent are done, mark parent done
        let curParentId = task.chunk_parent;
        while (curParentId) {
          const parent = db.prepare('SELECT * FROM tasks WHERE id = ?').get(curParentId);
          if (!parent) break;
          const remaining = db.prepare("SELECT COUNT(*) AS c FROM tasks WHERE chunk_parent = ? AND state != 'done'").get(curParentId).c;
          if (remaining > 0) break;
          if (parent.state !== 'done') {
            db.prepare('UPDATE tasks SET state = ?, finished_at = ? WHERE id = ?').run('done', ts, parent.id);
            appendLog(db, {
              entityType: 'task',
              entityId: parent.id,
              event: 'cascade_done_up',
              fromState: parent.state,
              toState: 'done',
              actor,
              detail: { childId: taskId, title: parent.title, division: parent.division },
              ts,
            });
          }
          curParentId = parent.chunk_parent;
        }
      } else {
        // Reopening a child reopens any 'done' parent back to 'split'
        let curParentId = task.chunk_parent;
        while (curParentId) {
          const parent = db.prepare('SELECT * FROM tasks WHERE id = ?').get(curParentId);
          if (!parent) break;
          if (parent.state === 'done') {
            db.prepare('UPDATE tasks SET state = ?, finished_at = NULL WHERE id = ?').run('split', parent.id);
            appendLog(db, {
              entityType: 'task',
              entityId: parent.id,
              event: 'cascade_reopen_up',
              fromState: 'done',
              toState: 'split',
              actor,
              detail: { childId: taskId, title: parent.title, division: parent.division },
              ts,
            });
          }
          curParentId = parent.chunk_parent;
        }
      }
    }

    if (toState === 'done' && fromState !== 'done') {
      recordGlanceTaskCompletion(db, task, ts);
    }

    return db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  });
}

export function getQueueStats(db, {
  now = new Date(),
  challengeTarget = DEFAULT_CHALLENGE_TARGET,
  quickWinMinutes = DEFAULT_QUICK_WIN_MINUTES,
  deadlineBufferHours = DEFAULT_DEADLINE_BUFFER_HOURS,
} = {}) {
  const byStateRows = db.prepare(`
    SELECT state, COUNT(*) AS count, COALESCE(SUM(estimated_minutes), 0) AS minutes
    FROM tasks
    GROUP BY state
  `).all();

  const byState = {};
  let totalLeaf = 0;
  let totalMinutes = 0;
  for (const r of byStateRows) {
    byState[r.state] = { count: r.count, hours: Math.round((r.minutes / 60) * 10) / 10 };
    if (r.state !== 'split') {
      totalLeaf += r.count;
      totalMinutes += r.minutes;
    }
  }

  const byDivision = db.prepare(`
    SELECT division,
           COUNT(*) AS total,
           SUM(CASE WHEN state = 'queued' THEN 1 ELSE 0 END) AS queued,
           SUM(CASE WHEN state = 'done' THEN 1 ELSE 0 END) AS done,
           COALESCE(SUM(estimated_minutes), 0) AS minutes
    FROM tasks
    WHERE state != 'split'
    GROUP BY division
    ORDER BY total DESC
  `).all();

  const bySource = db.prepare(`
    SELECT source_list,
           COUNT(*) AS total,
           SUM(CASE WHEN state = 'queued' THEN 1 ELSE 0 END) AS queued,
           SUM(CASE WHEN state = 'done' THEN 1 ELSE 0 END) AS done
    FROM tasks
    WHERE state != 'split'
    GROUP BY source_list
    ORDER BY total DESC
  `).all();

  const queued = getOrderedQueue(db, { now, quickWinMinutes, deadlineBufferHours });
  const tierCounts = { CRITICAL_DEADLINE: 0, QUICK_WIN: 0, DEADLINE_SCHEDULED: 0, BACKLOG: 0 };
  for (const t of queued) tierCounts[t.queue_tier] = (tierCounts[t.queue_tier] || 0) + 1;

  const rosterRow = db.prepare(`
    SELECT
      SUM(CASE WHEN is_active = 1 THEN 1 ELSE 0 END) AS active_count,
      SUM(CASE WHEN is_active = 0 THEN 1 ELSE 0 END) AS benched_count
    FROM agents
  `).get();

  const itchRow = db.prepare(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN problem IS NOT NULL THEN 1 ELSE 0 END) AS populated,
      SUM(CASE WHEN problem IS NULL THEN 1 ELSE 0 END) AS empty_slots
    FROM itch_problems
  `).get();

  const hierarchyRows = db.prepare(`
    SELECT json_extract(metadata, '$.level') AS lvl, COUNT(*) AS cnt
    FROM tasks
    GROUP BY lvl
  `).all();
  const hierarchy = Object.fromEntries(hierarchyRows.filter((r) => r.lvl).map((r) => [r.lvl, r.cnt]));

  const leafDoneRow = db.prepare(`
    SELECT COUNT(*) AS c FROM tasks t
    WHERE t.state = 'done'
      AND NOT EXISTS (SELECT 1 FROM tasks c WHERE c.chunk_parent = t.id)
  `).get();
  const doneCount = leafDoneRow?.c || 0;
  return {
    challengeTarget,
    progressLabel: `Tasks done: ${doneCount} of ${challengeTarget}`,
    doneCount,
    totalLeafTasks: totalLeaf,
    splitParentCount: byState.split?.count || 0,
    totalEstimatedHours: Math.round((totalMinutes / 60) * 10) / 10,
    roster: {
      active: rosterRow?.active_count || 0,
      benched: rosterRow?.benched_count || 0,
    },
    itch: {
      total: itchRow?.total || 0,
      populated: itchRow?.populated || 0,
      emptySlots: itchRow?.empty_slots || 0,
    },
    hierarchy: {
      mains: hierarchy.main || 0,
      subtasks: hierarchy.subtask || 0,
      microTasks: hierarchy.micro || 0,
    },
    byState,
    tierCounts,
    byDivision,
    bySource,
  };
}

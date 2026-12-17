// Tyler Tower v2 — Shared Chat Adapter Core
// One shared core for queue dispatch, retries, rate limiting, ranked model fallback,
// safety-gate pausing, artifact persistence, and SQLite run/state logging.
// Adding chat #11 means adding one thin plugin in v2/adapters/plugins/.
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_MODEL_FALLBACK_ORDER } from '../config.mjs';
import { appendLog, getSetting, nowIso, withTransaction } from '../db.mjs';
import { transitionTask } from '../queue.mjs';
import { evaluateSafetyGate } from '../safety.mjs';

export class AdapterError extends Error {
  constructor(message, {
    code = 'ADAPTER_ERROR',
    retryAfterMs = 60000,
    retriable = false,
    detail = {},
  } = {}) {
    super(message);
    this.name = 'AdapterError';
    this.code = code;
    this.retryAfterMs = retryAfterMs;
    this.retriable = retriable;
    this.detail = detail;
  }
}

export function buildTaskPrompt(task, agent, db) {
  let meta = {};
  try { meta = JSON.parse(task.metadata || '{}'); } catch {}
  const mainContext = meta.main_title ? `Main goal (#${meta.main_rank || '?'}): ${meta.main_title}` : '';
  const subtaskContext = meta.subtask_name ? `Subtask: ${meta.subtask_name}` : '';

  const agentLine = agent
    ? `You are acting as ${agent.name} (${agent.role || agent.division}) in the ${agent.division.toUpperCase()} division.`
    : `Division: ${task.division.toUpperCase()}.`;

  const recentSetting = db ? getSetting(db, 'business_name', 'UB Agentic Labs') : 'UB Agentic Labs';

  return [
    `Workspace: ${recentSetting} (Tyler Tower v2)`,
    agentLine,
    mainContext,
    subtaskContext,
    `Task ID: ${task.id}`,
    `Task: ${task.title}`,
    task.description ? `Context: ${task.description}` : '',
    task.deadline ? `Deadline: ${task.deadline}` : '',
    '',
    'Produce the concrete, ready-to-use deliverable or exact next action result for this micro-task. Be concise, factual, and self-contained.',
  ]
    .filter(Boolean)
    .join('\n');
}

export class AdapterCore {
  constructor({
    db,
    cfg,
    plugins = [],
    browserManager = null,
    logger = console,
  }) {
    this.db = db;
    this.cfg = cfg;
    this.browserManager = browserManager;
    this.logger = logger;
    this.plugins = new Map();
    for (const p of plugins) this.registerPlugin(p);
  }

  registerPlugin(plugin) {
    if (!plugin || !plugin.id) throw new Error('Plugin must define an id');
    this.plugins.set(plugin.id, plugin);
  }

  getPlugin(id) {
    return this.plugins.get(id) || null;
  }

  listConnections() {
    return this.db.prepare(`
      SELECT * FROM chat_connections
      ORDER BY enabled DESC, onboarding_order ASC
    `).all();
  }

  selectCandidates(task, { now = new Date() } = {}) {
    const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
    const rows = this.db.prepare(`
      SELECT * FROM chat_connections
      WHERE enabled = 1
      ORDER BY onboarding_order ASC
    `).all();

    const fallbackOrder = getSetting(this.db, 'model_fallback_order', this.cfg.modelFallbackOrder || DEFAULT_MODEL_FALLBACK_ORDER);
    const fallbackRank = new Map(fallbackOrder.map((id, idx) => [id, idx]));

    const available = rows.filter((row) => {
      if (!this.plugins.has(row.adapter_plugin)) return false;
      if (row.quota_state === 'rate_limited' || row.quota_state === 'exhausted') {
        const resetMs = row.quota_reset_at ? Date.parse(row.quota_reset_at) : NaN;
        if (Number.isFinite(resetMs) && resetMs <= nowMs) {
          this.db.prepare(`
            UPDATE chat_connections
            SET quota_state = 'ok', quota_reset_at = NULL, health = 'healthy', last_checked_at = ?
            WHERE id = ?
          `).run(nowIso(now), row.id);
          return true;
        }
        return false;
      }
      return row.health !== 'down';
    });

    const taskType = String(task.task_type || 'general').toLowerCase();

    available.sort((a, b) => {
      const pa = this.plugins.get(a.adapter_plugin);
      const pb = this.plugins.get(b.adapter_plugin);
      const aMatch = Array.isArray(pa?.strengths) && pa.strengths.includes(taskType) ? 0 : 1;
      const bMatch = Array.isArray(pb?.strengths) && pb.strengths.includes(taskType) ? 0 : 1;
      if (aMatch !== bMatch) return aMatch - bMatch;

      // Onboarding #1 front door (e.g. instinct) or explicit ranked fallback order
      const aOrder = a.onboarding_order ?? 99;
      const bOrder = b.onboarding_order ?? 99;
      if (aOrder === 1 || bOrder === 1) return aOrder - bOrder;

      const fa = fallbackRank.has(a.id) ? fallbackRank.get(a.id) : 50 + aOrder;
      const fb = fallbackRank.has(b.id) ? fallbackRank.get(b.id) : 50 + bOrder;
      return fa - fb;
    });

    return available;
  }

  recoverRateLimitedTasks(now = new Date()) {
    const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
    const ts = nowIso(now);

    const readyChats = this.db.prepare(`
      SELECT id, quota_reset_at FROM chat_connections
      WHERE enabled = 1 AND quota_state IN ('rate_limited', 'exhausted') AND quota_reset_at IS NOT NULL
    `).all().filter((c) => Date.parse(c.quota_reset_at) <= nowMs);

    if (readyChats.length === 0) return { resetChats: 0, requeuedTasks: 0 };

    for (const c of readyChats) {
      this.db.prepare(`
        UPDATE chat_connections
        SET quota_state = 'ok', quota_reset_at = NULL, health = 'healthy', last_checked_at = ?
        WHERE id = ?
      `).run(ts, c.id);
      appendLog(this.db, {
        entityType: 'chat',
        entityId: c.id,
        event: 'chat_quota_reset',
        fromState: 'rate_limited',
        toState: 'ok',
        actor: 'adapter-core',
        ts,
      });
    }

    const limitedTasks = this.db.prepare(`SELECT id FROM tasks WHERE state = 'rate_limited'`).all();
    for (const t of limitedTasks) {
      transitionTask(this.db, t.id, 'queued', {
        actor: 'adapter-core',
        event: 'task_requeued_after_quota_reset',
        ts,
      });
    }

    return { resetChats: readyChats.length, requeuedTasks: limitedTasks.length };
  }

  saveArtifact(task, { chatId, prompt, reply, agent }) {
    const artifactsDir = path.join(this.cfg.dataDir, 'artifacts');
    fs.mkdirSync(artifactsDir, { recursive: true });
    const filePath = path.join(artifactsDir, `${task.id}.md`);
    const content = [
      `# ${task.title}`,
      '',
      `- **Task ID**: \`${task.id}\``,
      `- **Division**: ${task.division}`,
      `- **Agent**: ${agent ? `${agent.name} (${agent.id})` : task.assigned_agent || 'unassigned'}`,
      `- **Chat Used**: ${chatId}`,
      `- **Completed At**: ${nowIso()}`,
      '',
      '## Prompt Sent',
      '```text',
      prompt,
      '```',
      '',
      '## Reply',
      reply,
      '',
    ].join('\n');
    fs.writeFileSync(filePath, content, 'utf8');
    return filePath;
  }

  async executeTask(task, {
    dryRun = false,
    now = new Date(),
    maxRetriesPerChat = 2,
  } = {}) {
    const ts = nowIso(now);
    const agent = task.assigned_agent
      ? this.db.prepare('SELECT * FROM agents WHERE id = ?').get(task.assigned_agent)
      : null;

    const safetyGates = getSetting(this.db, 'safety_gates', this.cfg.safetyGates);
    const gate = evaluateSafetyGate({
      text: `${task.title} ${task.description || ''}`,
      gates: safetyGates,
    });

    if (gate.requiresApproval) {
      if (dryRun) {
        return {
          dryRun: true,
          outcome: 'would_pause_for_approval',
          taskId: task.id,
          gate,
        };
      }
      const approvalId = `apr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      withTransaction(this.db, () => {
        this.db.prepare(`
          INSERT INTO approvals (id, task_id, gate_type, payload_summary, state, created_at)
          VALUES (?, ?, ?, ?, 'pending', ?)
        `).run(approvalId, task.id, gate.gateType, `${task.title} — ${gate.reason}`, ts);
      });
      transitionTask(this.db, task.id, 'waiting_approval', {
        actor: 'safety-gate',
        event: 'approval_requested',
        detail: { approvalId, gateType: gate.gateType, reason: gate.reason },
        ts,
      });
      return {
        dryRun: false,
        outcome: 'approval_paused',
        taskId: task.id,
        approvalId,
        gate,
      };
    }

    const candidates = this.selectCandidates(task, { now });
    const prompt = buildTaskPrompt(task, agent, this.db);

    if (dryRun) {
      return {
        dryRun: true,
        outcome: candidates.length ? 'dry_run_ready' : 'dry_run_no_enabled_chat',
        taskId: task.id,
        title: task.title,
        agentId: agent?.id || task.assigned_agent,
        candidates: candidates.map((c) => c.id),
        promptPreview: prompt,
      };
    }

    if (candidates.length === 0) {
      // Never silently fail when chats are all limited/down: queue as rate_limited for retry
      transitionTask(this.db, task.id, 'rate_limited', {
        actor: 'adapter-core',
        event: 'all_chats_unavailable',
        detail: { reason: 'No enabled/healthy chat connections available' },
        ts,
      });
      return {
        dryRun: false,
        outcome: 'rate_limited',
        taskId: task.id,
        reason: 'No enabled/healthy chat connections available',
      };
    }

    transitionTask(this.db, task.id, 'in_progress', {
      actor: 'adapter-core',
      event: 'task_dispatched',
      detail: { candidates: candidates.map((c) => c.id) },
      ts,
    });

    const errors = [];
    for (const conn of candidates) {
      const plugin = this.plugins.get(conn.adapter_plugin);
      let attempt = 0;

      while (attempt < maxRetriesPerChat) {
        attempt++;
        const runId = `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
        const startedAt = nowIso();
        this.db.prepare(`
          INSERT INTO runs (id, task_id, agent_id, chat_used, started_at, outcome, log)
          VALUES (?, ?, ?, ?, ?, 'running', ?)
        `).run(runId, task.id, agent?.id || null, conn.id, startedAt, `Attempt ${attempt} via ${conn.id}`);

        try {
          const result = await plugin.sendPrompt({
            prompt,
            task,
            agent,
            connection: conn,
            db: this.db,
            cfg: this.cfg,
            browserManager: this.browserManager,
          });

          const endedAt = nowIso();
          const reply = String(result?.reply || '').trim();
          if (!reply) {
            throw new AdapterError('Empty reply returned by adapter', {
              code: 'EMPTY_REPLY',
              retriable: true,
            });
          }

          const tokensIn = Number(result?.tokensIn || 0);
          const tokensOut = Number(result?.tokensOut || 0);
          const costUsd = Number(result?.costUsd || 0);
          const artifactPath = this.saveArtifact(task, {
            chatId: conn.id,
            prompt,
            reply,
            agent,
          });

          withTransaction(this.db, () => {
            this.db.prepare(`
              UPDATE runs
              SET ended_at = ?, tokens_in = ?, tokens_out = ?, cost_usd = ?, outcome = 'completed', log = ?
              WHERE id = ?
            `).run(endedAt, tokensIn, tokensOut, costUsd, reply.slice(0, 4000), runId);

            this.db.prepare(`
              UPDATE chat_connections
              SET daily_usage = daily_usage + 1,
                  daily_tokens = daily_tokens + ?,
                  quota_state = 'ok',
                  health = 'healthy',
                  last_checked_at = ?
              WHERE id = ?
            `).run(tokensIn + tokensOut, endedAt, conn.id);

            if (agent?.id) {
              const elapsedMin = Math.max(0.1, (Date.parse(endedAt) - Date.parse(startedAt)) / 60000);
              this.db.prepare(`
                UPDATE agents SET lifetime_minutes = lifetime_minutes + ?, updated_at = ? WHERE id = ?
              `).run(Math.round(elapsedMin * 100) / 100, endedAt, agent.id);
            }
          });

          transitionTask(this.db, task.id, 'done', {
            actor: conn.id,
            event: 'task_completed',
            resultArtifactLink: artifactPath,
            detail: {
              runId,
              chatUsed: conn.id,
              replyChars: reply.length,
              artifactPath,
            },
            ts: endedAt,
          });

          return {
            dryRun: false,
            outcome: 'completed',
            taskId: task.id,
            runId,
            chatUsed: conn.id,
            reply,
            artifactPath,
          };
        } catch (err) {
          const endedAt = nowIso();
          const code = err?.code || 'ADAPTER_ERROR';
          const isRateLimit = code === 'RATE_LIMITED';
          const isAuth = code === 'AUTH_REQUIRED' || code === 'UNCONFIGURED';
          const retriable = Boolean(err?.retriable) && !isRateLimit && !isAuth;

          this.db.prepare(`
            UPDATE runs SET ended_at = ?, outcome = ?, log = ? WHERE id = ?
          `).run(endedAt, isRateLimit ? 'rate_limited' : 'failed', String(err.message || err), runId);

          appendLog(this.db, {
            entityType: 'run',
            entityId: runId,
            event: isRateLimit ? 'chat_rate_limited' : 'adapter_attempt_failed',
            actor: conn.id,
            detail: { taskId: task.id, attempt, code, error: String(err.message || err) },
            ts: endedAt,
          });

          errors.push({ chatId: conn.id, code, message: String(err.message || err) });

          if (isRateLimit) {
            const resetAt = new Date(Date.now() + (err.retryAfterMs || 15 * 60 * 1000)).toISOString();
            this.db.prepare(`
              UPDATE chat_connections
              SET quota_state = 'rate_limited', quota_reset_at = ?, health = 'degraded', last_checked_at = ?
              WHERE id = ?
            `).run(resetAt, endedAt, conn.id);
            break; // fall down ranked fallback list
          }

          if (isAuth || code === 'DOWN') {
            this.db.prepare(`
              UPDATE chat_connections
              SET health = 'down', last_checked_at = ?
              WHERE id = ?
            `).run(endedAt, conn.id);
            break;
          }

          if (!retriable || attempt >= maxRetriesPerChat) {
            this.db.prepare(`
              UPDATE chat_connections
              SET health = 'degraded', last_checked_at = ?
              WHERE id = ?
            `).run(endedAt, conn.id);
            break;
          }
        }
      }
    }

    // All candidate chats were rate-limited or failed -> queue as rate_limited so nothing is silently lost
    transitionTask(this.db, task.id, 'rate_limited', {
      actor: 'adapter-core',
      event: 'task_slipped_to_retry_queue',
      errorMessage: errors.map((e) => `${e.chatId}: ${e.message}`).join(' | ').slice(0, 1000),
      detail: { errors },
    });

    return {
      dryRun: false,
      outcome: 'rate_limited',
      taskId: task.id,
      errors,
    };
  }
}

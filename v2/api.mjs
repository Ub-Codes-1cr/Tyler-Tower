// Tyler Tower v2 — SQLite-Backed HTTP API Handler (Phase 8)
// Serves live v2 state from data/tyler-tower-v2.db for the UI, Tailscale clients, and worker nodes.
import { DEFAULT_MODEL_CATALOG, loadV2Config } from './config.mjs';
import {
  appendLog,
  getActiveRoster,
  getSetting,
  logAction,
  nowIso,
  openDatabase,
  setActiveRoster,
  withTransaction,
} from './db.mjs';
import { ensureAllowedWorkDir, FolderGuardError } from './folder-guard.mjs';
import {
  fileToolLevel,
  isFileTool,
  listFileTools,
  resolveToolPaths,
  runFileTool,
  summarizeToolInput,
} from './file-tools.mjs';
import {
  isShellTool,
  listShellTools,
  preflightShellTool,
  runShellTool,
  shellToolLevel,
  summarizeShellInput,
} from './shell-tools.mjs';
import {
  browserToolLevel,
  isBrowserTool,
  listBrowserTools,
  preflightBrowserTool,
  runBrowserTool,
  summarizeBrowserInput,
} from './browser-tools.mjs';
import {
  isResearchTool,
  listResearchTools,
  preflightResearchTool,
  researchToolLevel,
  runResearchTool,
  summarizeResearchInput,
} from './research-tools.mjs';
import {
  isScheduleTool,
  listScheduleTools,
  preflightScheduleTool,
  runScheduleTool,
  scheduleToolLevel,
  summarizeScheduleInput,
} from './schedule-tools.mjs';
import {
  isPlanningTool,
  listPlanningTools,
  planningToolLevel,
  preflightPlanningTool,
  runPlanningTool,
  summarizePlanningInput,
} from './planning-tools.mjs';
import {
  isCalendarTool,
  listCalendarTools,
  calendarToolLevel,
  preflightCalendarTool,
  runCalendarTool,
  summarizeCalendarInput,
} from './calendar-tools.mjs';
import {
  isMailTool,
  listMailTools,
  mailToolLevel,
  preflightMailTool,
  runMailTool,
  summarizeMailInput,
} from './mail-tools.mjs';
import {
  isErrandTool,
  listErrandTools,
  errandToolLevel,
  preflightErrandTool,
  runErrandTool,
  summarizeErrandInput,
} from './errand-tools.mjs';
import {
  isGoogleTool,
  listGoogleTools,
  googleToolLevel,
  preflightGoogleTool,
  runGoogleTool,
  summarizeGoogleInput,
} from './google-tools.mjs';
import {
  buildGlanceDryRunPayload,
  getGlanceConfig,
  GLANCE_LABEL,
  ingestGlanceEvent,
} from './glance360.mjs';
import { getOrderedQueue, getQueueStats, peekNextTask, transitionTask } from './queue.mjs';
import { searchSkills } from './skills-manager.mjs';
import { buildMorningSummary, getIstDateString } from './summary.mjs';
import { ensureWorkerToken, getTailscaleInfo, isTailscaleIp } from './tailscale.mjs';

export function createV2Api(options = {}) {
  const cfg = options.cfg || loadV2Config(options);
  const { db, dbPath } = openDatabase({ cfg });
  const workerToken = ensureWorkerToken(db);

  // Tools whose approval starts a background job instead of blocking the HTTP request.
  const ASYNC_TOOLS = new Set(['yt.transcript']);

  // A fresh process cannot own a job started by a previous one: mark leftovers as interrupted
  // so yt.job never reports a dead job as running.
  const leftoverJobs = db.prepare("SELECT id, approval_id FROM tool_jobs WHERE status = 'running'").all();
  if (leftoverJobs.length) {
    const sweptTs = nowIso();
    withTransaction(db, () => {
      for (const job of leftoverJobs) {
        db.prepare("UPDATE tool_jobs SET status = 'error', result = ?, finished_at = ? WHERE id = ?")
          .run('interrupted by server restart — rerun yt.transcript', sweptTs, job.id);
        if (job.approval_id) {
          db.prepare("UPDATE pending_tool_calls SET status = 'failed', result = ?, executed_at = ? WHERE approval_id = ? AND status = 'pending'")
            .run('interrupted by server restart — rerun yt.transcript', sweptTs, job.approval_id);
        }
      }
    });
  }

  // Phase 8B–8J tool registry: file, shell/git/gh, browser, research, schedules, planning, calendar, mail, errands, google status.
  const isTool = (tool) => isFileTool(tool) || isShellTool(tool) || isBrowserTool(tool)
    || isResearchTool(tool) || isScheduleTool(tool) || isPlanningTool(tool)
    || isCalendarTool(tool) || isMailTool(tool) || isErrandTool(tool) || isGoogleTool(tool);
  const toolLevel = (tool) => (isFileTool(tool)
    ? fileToolLevel(tool)
    : isBrowserTool(tool)
      ? browserToolLevel(tool)
      : isResearchTool(tool)
        ? researchToolLevel(tool)
        : isScheduleTool(tool)
          ? scheduleToolLevel(tool)
          : isPlanningTool(tool)
            ? planningToolLevel(tool)
            : isCalendarTool(tool)
              ? calendarToolLevel(tool)
              : isMailTool(tool)
                ? mailToolLevel(tool)
                : isErrandTool(tool)
                  ? errandToolLevel(tool)
                  : isGoogleTool(tool) ? googleToolLevel(tool) : shellToolLevel(tool));
  const toolSummary = (tool, input) => (isFileTool(tool)
    ? summarizeToolInput(tool, input)
    : isBrowserTool(tool)
      ? summarizeBrowserInput(tool, input)
      : isResearchTool(tool)
        ? summarizeResearchInput(tool, input)
        : isScheduleTool(tool)
          ? summarizeScheduleInput(tool, input)
          : isPlanningTool(tool)
            ? summarizePlanningInput(tool, input)
            : isCalendarTool(tool)
              ? summarizeCalendarInput(tool, input)
              : isMailTool(tool)
                ? summarizeMailInput(tool, input)
                : isErrandTool(tool)
                  ? summarizeErrandInput(tool, input)
                  : isGoogleTool(tool) ? summarizeGoogleInput(tool, input) : summarizeShellInput(tool, input));
  const preflightTool = (tool, input) => (isFileTool(tool)
    ? resolveToolPaths(tool, input, cfg.allowedWorkDir)
    : isBrowserTool(tool)
      ? preflightBrowserTool(tool, input, cfg.allowedWorkDir)
      : isResearchTool(tool)
        ? preflightResearchTool(tool, input, cfg.allowedWorkDir)
        : isScheduleTool(tool)
          ? preflightScheduleTool(tool, input)
          : isPlanningTool(tool)
            ? preflightPlanningTool(tool, input, cfg.allowedWorkDir)
            : isCalendarTool(tool)
              ? preflightCalendarTool(tool, input)
              : isMailTool(tool)
                ? preflightMailTool(tool, input)
                : isErrandTool(tool)
                  ? preflightErrandTool(tool, input)
                  : isGoogleTool(tool) ? preflightGoogleTool(tool, input)
                    : preflightShellTool(tool, input, cfg.allowedWorkDir));
  const executeTool = (tool, input) => (isFileTool(tool)
    ? runFileTool({ allowedDir: cfg.allowedWorkDir, tool, input })
    : isBrowserTool(tool)
      ? runBrowserTool({ allowedDir: cfg.allowedWorkDir, tool, input })
      : isResearchTool(tool)
        ? runResearchTool({ db, allowedDir: cfg.allowedWorkDir, trashDir: cfg.trashDir, tool, input })
        : isScheduleTool(tool)
          ? runScheduleTool({ db, tool, input })
          : isPlanningTool(tool)
            ? runPlanningTool({ db, allowedDir: cfg.allowedWorkDir, tool, input })
            : isCalendarTool(tool)
              ? runCalendarTool({ allowedDir: cfg.allowedWorkDir, tool, input })
              : isMailTool(tool)
                ? runMailTool({ allowedDir: cfg.allowedWorkDir, tool, input })
                : isErrandTool(tool)
                  ? runErrandTool({ db, allowedDir: cfg.allowedWorkDir, tool, input })
                  : isGoogleTool(tool)
                    ? runGoogleTool({ tool, input })
                    : runShellTool({ allowedDir: cfg.allowedWorkDir, tool, input }));
  const allToolDefs = () => [...listFileTools(), ...listShellTools(), ...listBrowserTools(), ...listResearchTools(), ...listScheduleTools(), ...listPlanningTools(), ...listCalendarTools(), ...listMailTools(), ...listErrandTools(), ...listGoogleTools()];

  function challengeDay(now = new Date()) {
    const ist = getIstDateString(now);
    const day = Number(ist.split('-')[2]) || 1;
    return Math.max(1, Math.min(30, day));
  }

  function getStatePayload() {
    const now = new Date();
    const stats = getQueueStats(db, {
      now,
      challengeTarget: cfg.challengeTarget,
      quickWinMinutes: cfg.quickWinMinutes,
      deadlineBufferHours: cfg.deadlineBufferHours,
    });
    const roster = getActiveRoster(db);
    const queue = getOrderedQueue(db, {
      states: ['queued', 'in_progress', 'waiting_approval', 'rate_limited', 'done'],
      now,
      limit: 120,
      quickWinMinutes: cfg.quickWinMinutes,
      deadlineBufferHours: cfg.deadlineBufferHours,
    });
    const chats = db.prepare(`
      SELECT * FROM chat_connections
      ORDER BY onboarding_order ASC
    `).all();
    const approvals = db.prepare(`
      SELECT a.*, t.title AS task_title, t.division, t.assigned_agent
      FROM approvals a
      LEFT JOIN tasks t ON t.id = a.task_id
      ORDER BY CASE WHEN a.state = 'pending' THEN 0 ELSE 1 END, a.created_at DESC
      LIMIT 50
    `).all();
    const skills = searchSkills(db);
    const glanceRows = db.prepare('SELECT * FROM daily_stats ORDER BY stat_date DESC LIMIT 7').all();
    const glanceFeed = db.prepare(`
      SELECT * FROM state_logs
      WHERE event IN ('glance_feed_event', 'glance_ingest', 'glance_pushed', 'glance_day_queued')
      ORDER BY id DESC LIMIT 15
    `).all();
    const gcfg = getGlanceConfig(db);
    const glanceDryRun = buildGlanceDryRunPayload(db, now);
    const recentLogs = db.prepare('SELECT * FROM state_logs ORDER BY id DESC LIMIT 40').all();
    const actionLogs = db.prepare('SELECT * FROM action_logs ORDER BY id DESC LIMIT 50').all();
    const reminders = db.prepare(
      "SELECT id, title, due_at, repeat, fired_at FROM reminders WHERE status = 'active' ORDER BY due_at LIMIT 20"
    ).all();
    const watches = db.prepare(
      "SELECT id, url, label, status, last_checked_at, last_changed_at FROM watches ORDER BY (status != 'active'), created_at DESC LIMIT 20"
    ).all();
    const allowedWorkDir = ensureAllowedWorkDir(cfg.allowedWorkDir);
    const safetyGates = getSetting(db, 'safety_gates', cfg.safetyGates);
    const daemonEnabled = Boolean(getSetting(db, 'daemon_enabled', true));

    return {
      ok: true,
      dbPath,
      now: now.toISOString(),
      dayOfChallenge: challengeDay(now),
      challengeDays: 30,
      stats,
      progressLabel: stats.progressLabel,
      daemonEnabled,
      safetyGates,
      roster,
      chats,
      queue,
      approvals,
      skills,
      modelCatalog: DEFAULT_MODEL_CATALOG,
      glance: {
        label: GLANCE_LABEL,
        configured: Boolean(gcfg.url && gcfg.token),
        config: { url: gcfg.url ? '(configured)' : '', hasToken: Boolean(gcfg.token) },
        rows: glanceRows,
        feed: glanceFeed,
        dryRunPayload: glanceDryRun,
      },
      recentLogs,
      actionLogs,
      reminders,
      watches,
      allowedWorkDir,
      tailscale: getTailscaleInfo({ port: cfg.port }),
    };
  }

  async function handleRequest(req, res, url, readBody) {
    const sendJson = (code, data) => {
      res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(data));
    };

    if (!url.pathname.startsWith('/api/v2/')) return false;

    try {
      if (url.pathname === '/api/v2/state' && req.method === 'GET') {
        sendJson(200, getStatePayload());
        return true;
      }

      if (url.pathname === '/api/v2/tasks' && req.method === 'GET') {
        const limit = Number(url.searchParams.get('limit')) || 1000;
        const division = url.searchParams.get('division') || null;
        const list = getOrderedQueue(db, {
          states: ['split', 'queued', 'in_progress', 'waiting_approval', 'rate_limited', 'done', 'failed'],
          division,
          limit,
        });
        const divisions = db.prepare('SELECT DISTINCT division FROM tasks ORDER BY division ASC').all().map((r) => r.division);
        const skills = searchSkills(db);
        sendJson(200, { tasks: list, stats: getQueueStats(db), divisions, skills, modelCatalog: DEFAULT_MODEL_CATALOG });
        return true;
      }

      if (url.pathname === '/api/v2/models' && req.method === 'GET') {
        sendJson(200, { providers: DEFAULT_MODEL_CATALOG });
        return true;
      }

      if (url.pathname === '/api/v2/tasks' && req.method === 'POST') {
        const b = await readBody(req);
        const title = String(b.title || b.text || '').trim();
        if (!title) {
          sendJson(400, { error: 'Task title is required' });
          return true;
        }
        const validDivs = new Set(['emails', 'sales', 'marketing', 'ops', 'fin', 'delivery']);
        const division = validDivs.has(b.division || b.dept) ? (b.division || b.dept) : 'ops';
        const agentRow = db.prepare(`
          SELECT id FROM agents
          WHERE division = ? AND is_active = 1
          ORDER BY CASE WHEN role LIKE '%Lead%' THEN 0 ELSE 1 END, lifetime_completed ASC
          LIMIT 1
        `).get(division) || db.prepare('SELECT id FROM agents WHERE division = ? LIMIT 1').get(division);

        const ts = nowIso();
        const id = `ui-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        const scheduledFor = b.scheduled_for || (b.at ? new Date(b.at).toISOString() : null);
        const meta = JSON.stringify({
          created_via: 'ui',
          model: b.model || null,
          effort: b.effort || null,
          team: Boolean(b.team),
        });

        withTransaction(db, () => {
          db.prepare(`
            INSERT INTO tasks (
              id, title, description, source_list, division, assigned_agent,
              state, priority, estimated_minutes, task_type, scheduled_for, created_at, metadata
            ) VALUES (?, ?, ?, 'ui', ?, ?, 'queued', 60, 30, 'general', ?, ?, ?)
          `).run(id, title, String(b.description || ''), division, agentRow?.id || null, scheduledFor, ts, meta);

          appendLog(db, {
            entityType: 'task',
            entityId: id,
            event: 'task_created_ui',
            toState: 'queued',
            actor: 'ui',
            detail: { title, division, assigned_agent: agentRow?.id || null },
            ts,
          });
        });

        const created = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
        sendJson(200, { ok: true, task: created, stats: getQueueStats(db) });
        return true;
      }

      const taskStateMatch = url.pathname.match(/^\/api\/v2\/tasks\/([^/]+)\/state$/);
      if (taskStateMatch && req.method === 'POST') {
        const b = await readBody(req);
        const updated = transitionTask(db, decodeURIComponent(taskStateMatch[1]), b.state, {
          actor: b.actor || 'ui',
          event: 'ui_state_changed',
          detail: b.detail || {},
        });
        sendJson(200, { ok: true, task: updated, stats: getQueueStats(db) });
        return true;
      }

      if (url.pathname === '/api/v2/approvals' && req.method === 'GET') {
        const rows = db.prepare(`
          SELECT a.*, t.title AS task_title, t.division, t.assigned_agent
          FROM approvals a LEFT JOIN tasks t ON t.id = a.task_id
          ORDER BY CASE WHEN a.state = 'pending' THEN 0 ELSE 1 END, a.created_at DESC
        `).all();
        sendJson(200, { approvals: rows });
        return true;
      }

      const apprMatch = url.pathname.match(/^\/api\/v2\/approvals\/([^/]+)\/decide$/);
      if (apprMatch && req.method === 'POST') {
        const b = await readBody(req);
        const decision = b.decision === 'approved' ? 'approved' : 'denied';
        const note = String(b.note || '').trim();
        const id = decodeURIComponent(apprMatch[1]);
        const row = db.prepare('SELECT * FROM approvals WHERE id = ?').get(id);
        if (!row) {
          sendJson(404, { error: 'Approval not found' });
          return true;
        }
        const ts = nowIso();
        withTransaction(db, () => {
          db.prepare(`UPDATE approvals SET state = ?, decided_at = ?, decision_note = ? WHERE id = ?`)
            .run(decision, ts, note, id);
          appendLog(db, {
            entityType: 'approval',
            entityId: id,
            event: `approval_${decision}`,
            fromState: row.state,
            toState: decision,
            actor: 'owner-ui',
            detail: { taskId: row.task_id, gateType: row.gate_type, note },
            ts,
          });
        });
        transitionTask(db, row.task_id, decision === 'approved' ? 'queued' : 'cancelled', {
          actor: 'owner-ui',
          event: decision === 'approved' ? 'approval_granted_requeued' : 'approval_denied_cancelled',
          detail: { approvalId: id, note },
          ts,
        });

        // Phase 8B: execute the queued [W]/[X] file tool exactly once, on approval.
        const pendingCall = db.prepare('SELECT * FROM pending_tool_calls WHERE approval_id = ?').get(id);
        let execution = null;
        if (pendingCall && pendingCall.status === 'pending') {
          let pendingInput = {};
          try { pendingInput = JSON.parse(pendingCall.input_json || '{}'); } catch {}
          const doneTs = nowIso();
          if (decision === 'approved' && ASYNC_TOOLS.has(pendingCall.tool)) {
            const existing = db.prepare('SELECT id FROM tool_jobs WHERE approval_id = ?').get(id);
            if (existing) {
              execution = { status: 'running', jobId: existing.id, result: 'Job was already started once — not started again' };
            } else {
              const jobId = `job-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
              const level = pendingCall.approval_level;
              const summary = toolSummary(pendingCall.tool, pendingInput);
              db.prepare(`
                INSERT INTO tool_jobs (id, approval_id, tool, input_json, status, started_at)
                VALUES (?, ?, ?, ?, 'running', ?)
              `).run(jobId, id, pendingCall.tool, pendingCall.input_json, doneTs);
              void (async () => {
                // Yield first so the approval response is sent before the job starts.
                await new Promise((r) => setImmediate(r));
                let out;
                try {
                  out = await executeTool(pendingCall.tool, pendingInput);
                } catch (err) {
                  const refused = err instanceof FolderGuardError || err.code === 'DESTRUCTIVE_COMMAND_REFUSED';
                  out = { status: refused ? 'refused' : 'error', result: err.message };
                }
                const finTs = nowIso();
                try {
                  db.prepare('UPDATE tool_jobs SET status = ?, result = ?, finished_at = ? WHERE id = ?')
                    .run(out.status === 'ok' ? 'done' : 'error', out.result, finTs, jobId);
                  db.prepare('UPDATE pending_tool_calls SET status = ?, result = ?, executed_at = ? WHERE approval_id = ?')
                    .run(out.status === 'ok' ? 'executed' : 'failed', out.result, finTs, id);
                  logAction(db, {
                    tool: pendingCall.tool,
                    inputSummary: summary,
                    approvalLevel: level,
                    status: out.status,
                    result: out.result,
                    ts: finTs,
                  });
                } catch {
                  // Server shut down while the job ran: the job row keeps its last state.
                }
              })();
              execution = { status: 'running', jobId };
            }
          } else if (decision === 'approved') {
            let out;
            try {
              out = await executeTool(pendingCall.tool, pendingInput);
            } catch (err) {
              const refused = err instanceof FolderGuardError || err.code === 'DESTRUCTIVE_COMMAND_REFUSED';
              out = { status: refused ? 'refused' : 'error', result: err.message };
            }
            db.prepare('UPDATE pending_tool_calls SET status = ?, result = ?, executed_at = ? WHERE approval_id = ?')
              .run(out.status === 'ok' ? 'executed' : 'failed', out.result, doneTs, id);
            const logRow = logAction(db, {
              tool: pendingCall.tool,
              inputSummary: toolSummary(pendingCall.tool, pendingInput),
              approvalLevel: pendingCall.approval_level,
              status: out.status,
              result: out.result,
              ts: doneTs,
            });
            execution = { status: out.status, result: out.result, log: logRow };
          } else {
            db.prepare('UPDATE pending_tool_calls SET status = ?, result = ?, executed_at = ? WHERE approval_id = ?')
              .run('denied', 'Owner denied approval', doneTs, id);
            logAction(db, {
              tool: pendingCall.tool,
              inputSummary: toolSummary(pendingCall.tool, pendingInput),
              approvalLevel: pendingCall.approval_level,
              status: 'denied',
              result: 'Owner denied approval',
              ts: doneTs,
            });
            execution = { status: 'denied', result: 'Owner denied approval' };
          }
        }

        sendJson(200, { ok: true, id, decision, execution });
        return true;
      }

      if (url.pathname === '/api/v2/roster') {
        if (req.method === 'GET') {
          sendJson(200, getActiveRoster(db));
          return true;
        }
        if (req.method === 'POST') {
          const b = await readBody(req);
          if (!Array.isArray(b.activeIds)) {
            sendJson(400, { error: 'activeIds array required' });
            return true;
          }
          const updated = setActiveRoster(db, b.activeIds, 'ui-settings');
          sendJson(200, { ok: true, roster: updated });
          return true;
        }
      }

      if (url.pathname === '/api/v2/summary' && req.method === 'GET') {
        sendJson(200, buildMorningSummary(db, { cfg }));
        return true;
      }

      if (url.pathname === '/api/v2/glance' && req.method === 'GET') {
        const rows = db.prepare('SELECT * FROM daily_stats ORDER BY stat_date DESC LIMIT 30').all();
        const feed = db.prepare(`
          SELECT * FROM state_logs
          WHERE event IN ('glance_feed_event', 'glance_ingest', 'glance_pushed', 'glance_day_queued')
          ORDER BY id DESC LIMIT 20
        `).all();
        const gcfg = getGlanceConfig(db);
        sendJson(200, {
          label: GLANCE_LABEL,
          configured: Boolean(gcfg.url && gcfg.token),
          rows,
          feed,
          dryRunPayload: buildGlanceDryRunPayload(db),
        });
        return true;
      }

      if (url.pathname === '/api/v2/glance/ingest' && req.method === 'POST') {
        const expected = getGlanceConfig(db).ingestToken;
        if (!expected) {
          sendJson(503, { error: 'GLANCE_INGEST_TOKEN (or GLANCE_360_TOKEN) is not configured in environment' });
          return true;
        }
        const authHdr = String(req.headers.authorization || '');
        const bearer = authHdr.startsWith('Bearer ') ? authHdr.slice(7).trim() : '';
        const supplied = bearer || String(req.headers['x-glance-token'] || '').trim();
        if (!supplied || supplied !== expected) {
          sendJson(401, { error: 'Unauthorized Glance ingest token' });
          return true;
        }
        const b = await readBody(req);
        const stored = ingestGlanceEvent(db, b, 'glance-ingest');
        sendJson(200, { ok: true, stored });
        return true;
      }

      if (url.pathname === '/api/v2/skills' && req.method === 'GET') {
        sendJson(200, { skills: searchSkills(db) });
        return true;
      }

      if (url.pathname === '/api/v2/logs' && req.method === 'GET') {
        const rows = db.prepare('SELECT * FROM action_logs ORDER BY id DESC LIMIT 100').all();
        sendJson(200, { logs: rows, allowedWorkDir: ensureAllowedWorkDir(cfg.allowedWorkDir) });
        return true;
      }

      if (url.pathname === '/api/v2/tools/run' && req.method === 'POST') {
        const b = await readBody(req);
        const tool = String(b.tool || 'fs.read').trim();
        const input = b.input && typeof b.input === 'object' ? b.input : {};
        const ts = nowIso();
        const inputSummary = toolSummary(tool, input);

        if (!isTool(tool)) {
          sendJson(400, { error: `Unknown tool: ${tool}`, tools: allToolDefs() });
          return true;
        }

        const level = toolLevel(tool);

        if (level === 'W' || level === 'X') {
          // Refuse outside-folder paths and destructive shell verbs before they reach Approvals.
          try {
            preflightTool(tool, input);
          } catch (err) {
            const refused = err instanceof FolderGuardError || err.code === 'DESTRUCTIVE_COMMAND_REFUSED';
            const logRow = logAction(db, {
              tool,
              inputSummary,
              approvalLevel: level,
              status: refused ? 'refused' : 'error',
              result: err.message,
              ts,
            });
            sendJson(refused ? 403 : 400, { error: err.message, code: err.code || 'ERROR', log: logRow });
            return true;
          }

          const apprId = `appr-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
          const gateTaskId = b.taskId || 'local-tools-gate';
          withTransaction(db, () => {
            const hasTask = db.prepare('SELECT 1 FROM tasks WHERE id = ?').get(gateTaskId);
            if (!hasTask) {
              db.prepare(`
                INSERT INTO tasks (id, title, description, source_list, division, state, priority, estimated_minutes, created_at)
                VALUES (?, 'Local Tools Approval Gate', 'System gate for [W]/[X] local capabilities', 'system', 'ops', 'waiting_approval', 50, 5, ?)
              `).run(gateTaskId, ts);
            }
            db.prepare(`
              INSERT INTO approvals (id, task_id, gate_type, payload_summary, state, created_at)
              VALUES (?, ?, ?, ?, 'pending', ?)
            `).run(apprId, gateTaskId, `[${level}] ${tool}`, `${tool}: ${inputSummary}`, ts);
            db.prepare(`
              INSERT INTO pending_tool_calls (approval_id, tool, approval_level, input_json, status, created_at)
              VALUES (?, ?, ?, ?, 'pending', ?)
            `).run(apprId, tool, level, JSON.stringify(input).slice(0, 4000), ts);
          });
          const logRow = logAction(db, {
            tool,
            inputSummary,
            approvalLevel: level,
            status: 'pending_approval',
            result: `Queued in Approvals (${apprId})`,
            ts,
          });
          sendJson(202, { ok: true, pendingApproval: true, approvalId: apprId, log: logRow });
          return true;
        }

        // [R] runs immediately.
        try {
          const out = await executeTool(tool, input);
          const code = out.status === 'ok' ? 200 : out.status === 'not_found' ? 404 : out.status === 'unavailable' ? 503 : 400;
          const logRow = logAction(db, { tool, inputSummary, approvalLevel: level, status: out.status, result: out.result, ts });
          sendJson(code, { ok: out.status === 'ok', status: out.status, ...(out.data || {}), log: logRow });
          return true;
        } catch (err) {
          const refused = err instanceof FolderGuardError || err.code === 'DESTRUCTIVE_COMMAND_REFUSED';
          const logRow = logAction(db, {
            tool,
            inputSummary,
            approvalLevel: level,
            status: refused ? 'refused' : 'error',
            result: err.message,
            ts,
          });
          sendJson(refused ? 403 : 400, {
            error: err.message,
            code: err.code || 'ERROR',
            log: logRow,
          });
          return true;
        }
      }

      if (url.pathname === '/api/v2/itch') {
        if (req.method === 'GET') {
          const rows = db.prepare(`
            SELECT * FROM itch_problems
            ORDER BY CASE WHEN status = 'empty_slot' THEN 1 ELSE 0 END,
                     COALESCE(itch_score, 0) DESC,
                     id ASC
          `).all();
          const counts = { all: rows.length, open: 0, done: 0, queued: 0, empty_slot: 0 };
          for (const r of rows) counts[r.status] = (counts[r.status] || 0) + 1;
          sendJson(200, { items: rows, counts });
          return true;
        }
        if (req.method === 'POST') {
          const b = await readBody(req);
          const action = String(b.action || (b.id ? 'edit' : 'add'));
          const ts = nowIso();

          if (action === 'add') {
            const problem = String(b.problem || '').trim();
            if (!problem) {
              sendJson(400, { error: 'Problem text is required' });
              return true;
            }
            const category = String(b.category || 'General').trim() || 'General';
            const score = b.itch_score != null && b.itch_score !== '' ? Number(b.itch_score) : null;
            const note = String(b.note || '').trim();
            const id = `itch-ui-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
            withTransaction(db, () => {
              db.prepare(`
                INSERT INTO itch_problems (id, category, itch_score, problem, note, source, status, updated_at)
                VALUES (?, ?, ?, ?, ?, 'ui', 'open', ?)
              `).run(id, category, Number.isFinite(score) ? score : null, problem, note, ts);
              appendLog(db, { entityType: 'itch', entityId: id, event: 'itch_added', toState: 'open', actor: 'ui', detail: { category, problem }, ts });
            });
            const item = db.prepare('SELECT * FROM itch_problems WHERE id = ?').get(id);
            sendJson(200, { ok: true, item });
            return true;
          }

          const id = String(b.id || '').trim();
          const existing = db.prepare('SELECT * FROM itch_problems WHERE id = ?').get(id);
          if (!existing) {
            sendJson(404, { error: 'Itch problem not found' });
            return true;
          }

          if (action === 'solve' || action === 'reopen') {
            const nextStatus = action === 'solve' ? 'done' : (existing.problem ? 'open' : 'empty_slot');
            withTransaction(db, () => {
              db.prepare('UPDATE itch_problems SET status = ?, updated_at = ? WHERE id = ?').run(nextStatus, ts, id);
              appendLog(db, { entityType: 'itch', entityId: id, event: `itch_${action}`, fromState: existing.status, toState: nextStatus, actor: 'ui', detail: { problem: existing.problem }, ts });
            });
            const item = db.prepare('SELECT * FROM itch_problems WHERE id = ?').get(id);
            sendJson(200, { ok: true, item });
            return true;
          }

          if (action === 'edit') {
            const nextProblem = b.problem !== undefined ? String(b.problem).trim() : existing.problem;
            const nextCategory = b.category !== undefined ? String(b.category).trim() : existing.category;
            const nextNote = b.note !== undefined ? String(b.note).trim() : existing.note;
            const nextScore = b.itch_score !== undefined && b.itch_score !== '' ? Number(b.itch_score) : existing.itch_score;
            const nextStatus = b.status && ['open', 'empty_slot', 'queued', 'done'].includes(b.status)
              ? b.status
              : (existing.status === 'empty_slot' && nextProblem ? 'open' : existing.status);
            withTransaction(db, () => {
              db.prepare(`
                UPDATE itch_problems
                SET problem = ?, category = ?, note = ?, itch_score = ?, status = ?, updated_at = ?
                WHERE id = ?
              `).run(nextProblem || null, nextCategory || null, nextNote, Number.isFinite(nextScore) ? nextScore : null, nextStatus, ts, id);
              appendLog(db, { entityType: 'itch', entityId: id, event: 'itch_edited', fromState: existing.status, toState: nextStatus, actor: 'ui', detail: { problem: nextProblem }, ts });
            });
            const item = db.prepare('SELECT * FROM itch_problems WHERE id = ?').get(id);
            sendJson(200, { ok: true, item });
            return true;
          }

          sendJson(400, { error: `Unsupported itch action: ${action}` });
          return true;
        }
      }

      // Worker node endpoints (Ubuntu PC over Tailscale)
      if (url.pathname === '/api/v2/worker/claim' && req.method === 'POST') {
        const tok = req.headers['x-tyler-worker-token'];
        const remote = req.socket?.remoteAddress || '';
        if (tok !== workerToken && !isTailscaleIp(remote)) {
          sendJson(401, { error: 'Unauthorized worker' });
          return true;
        }
        const b = await readBody(req);
        const task = peekNextTask(db);
        if (task && !b.dryRun) {
          transitionTask(db, task.id, 'in_progress', {
            actor: b.workerId || 'tailscale-worker',
            event: 'worker_claimed',
          });
        }
        sendJson(200, { task: task || null });
        return true;
      }

      if (url.pathname === '/api/v2/worker/complete' && req.method === 'POST') {
        const tok = req.headers['x-tyler-worker-token'];
        const remote = req.socket?.remoteAddress || '';
        if (tok !== workerToken && !isTailscaleIp(remote)) {
          sendJson(401, { error: 'Unauthorized worker' });
          return true;
        }
        const b = await readBody(req);
        const nextState = b.outcome === 'completed' ? 'done' : 'failed';
        const updated = transitionTask(db, b.taskId, nextState, {
          actor: b.workerId || 'tailscale-worker',
          event: `worker_${nextState}`,
          resultArtifactLink: b.artifactPath || null,
          errorMessage: b.error || undefined,
        });
        sendJson(200, { ok: true, task: updated });
        return true;
      }

      sendJson(404, { error: 'v2 endpoint not found' });
      return true;
    } catch (err) {
      sendJson(500, { error: err.message });
      return true;
    }
  }

  return {
    db,
    dbPath,
    workerToken,
    getStatePayload,
    handleRequest,
    close: () => db.close(),
  };
}

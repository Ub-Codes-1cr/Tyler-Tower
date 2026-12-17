// Tyler Tower v2 — Local Daemon (Phase 2: Shared Adapter Core + Instinct Front Door)
// Runs locally on the Legion; browser UI stays display-and-command only.
// Ships with --dry-run mode so you can watch what it would do before it does it.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { BrowserSessionManager } from './adapters/browser-session.mjs';
import { AdapterCore } from './adapters/core.mjs';
import { loadDefaultPlugins } from './adapters/registry.mjs';
import { loadV2Config } from './config.mjs';
import { appendLog, nowIso, openDatabase } from './db.mjs';
import { flushGlanceQueue } from './glance360.mjs';
import { getQueueStats, peekNextTask } from './queue.mjs';
import { buildMorningSummary, formatMorningSummary, isNightShiftIst } from './summary.mjs';

export class TylerDaemon {
  constructor({
    db,
    cfg,
    dryRun = false,
    nightShiftOnly = false,
    plugins = null,
    browserManager = null,
    logger = console,
  }) {
    this.db = db;
    this.cfg = cfg;
    this.dryRun = dryRun;
    this.nightShiftOnly = nightShiftOnly;
    this.logger = logger;
    this.running = false;
    this.timer = null;
    this.tickCount = 0;
    this.busy = false;
    this.browserManager = browserManager || new BrowserSessionManager({
      profilesDir: path.join(cfg.dataDir, 'browser-profiles'),
      logger,
    });
    this.core = new AdapterCore({
      db,
      cfg,
      plugins: plugins || loadDefaultPlugins(),
      browserManager: this.browserManager,
      logger,
    });
  }

  start() {
    this.running = true;
    appendLog(this.db, {
      entityType: 'daemon',
      entityId: 'legion-daemon',
      event: this.dryRun ? 'daemon_dry_run_start' : 'daemon_start',
      actor: 'daemon',
      detail: {
        phase: 2,
        dryRun: this.dryRun,
        nightShiftOnly: this.nightShiftOnly,
        tickIntervalMs: this.cfg.tickIntervalMs,
        safetyGates: this.cfg.safetyGates,
        modelFallbackOrder: this.cfg.modelFallbackOrder,
      },
    });
  }

  async stop(reason = 'signal') {
    if (!this.running) return;
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.browserManager.closeAll();
    appendLog(this.db, {
      entityType: 'daemon',
      entityId: 'legion-daemon',
      event: 'daemon_stop',
      actor: 'daemon',
      detail: { reason, ticks: this.tickCount, dryRun: this.dryRun },
    });
  }

  async tick(now = new Date()) {
    if (this.busy) {
      return { action: 'tick_skipped_busy', dryRun: this.dryRun };
    }
    this.busy = true;
    try {
      this.tickCount++;
      const ts = nowIso(now);
      const inNightShift = isNightShiftIst(now);

      if (this.nightShiftOnly && !inNightShift) {
        const outcome = { action: 'outside_night_shift', inNightShift, dryRun: this.dryRun };
        appendLog(this.db, {
          entityType: 'daemon',
          entityId: 'legion-daemon',
          event: 'daemon_tick_skipped',
          actor: 'daemon',
          detail: outcome,
          ts,
        });
        return outcome;
      }

      if (!this.dryRun) {
        this.core.recoverRateLimitedTasks(now);
        // Glance 360 nightly 12:00 AM IST push + missed-day catch-up queue
        await flushGlanceQueue(this.db, { now, dryRun: false }).catch((err) => {
          appendLog(this.db, {
            entityType: 'daily_stat',
            entityId: 'glance-tick',
            event: 'glance_tick_error',
            actor: 'daemon',
            detail: { error: err.message },
            ts,
          });
        });
      }

      const nextTask = peekNextTask(this.db, {
        now,
        quickWinMinutes: this.cfg.quickWinMinutes,
        deadlineBufferHours: this.cfg.deadlineBufferHours,
      });

      if (!nextTask) {
        const stats = getQueueStats(this.db, {
          now,
          challengeTarget: this.cfg.challengeTarget,
          quickWinMinutes: this.cfg.quickWinMinutes,
          deadlineBufferHours: this.cfg.deadlineBufferHours,
        });
        const outcome = { action: 'idle_queue_empty', dryRun: this.dryRun, stats };
        appendLog(this.db, {
          entityType: 'daemon',
          entityId: 'legion-daemon',
          event: 'daemon_tick_idle',
          actor: 'daemon',
          detail: { dryRun: this.dryRun, totalLeafTasks: stats.totalLeafTasks },
          ts,
        });
        return outcome;
      }

      const execResult = await this.core.executeTask(nextTask, {
        dryRun: this.dryRun,
        now,
      });

      const outcome = {
        ...execResult,
        action: this.dryRun ? 'dry_run_would_dispatch' : execResult.outcome,
        inNightShift,
        tier: nextTask.queue_tier,
        reason: nextTask.queue_reason,
        division: nextTask.division,
        assignedAgent: nextTask.assigned_agent,
        estimatedMinutes: nextTask.estimated_minutes,
        chatCandidate: execResult.chatUsed
          ? { id: execResult.chatUsed }
          : (execResult.candidates?.[0] ? { id: execResult.candidates[0] } : { id: 'instinct' }),
        fallbackOrder: this.cfg.modelFallbackOrder,
      };

      appendLog(this.db, {
        entityType: 'daemon',
        entityId: nextTask.id,
        event: this.dryRun ? 'daemon_dry_run_tick' : 'daemon_tick',
        actor: 'daemon',
        detail: outcome,
        ts,
      });

      return outcome;
    } finally {
      this.busy = false;
    }
  }
}

function parseCliArgs(argv) {
  const args = {
    dryRun: false,
    once: false,
    summary: false,
    nightShiftOnly: false,
    dbPath: null,
    intervalMs: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') args.dryRun = true;
    else if (a === '--once') args.once = true;
    else if (a === '--summary') args.summary = true;
    else if (a === '--night-shift-only') args.nightShiftOnly = true;
    else if (a === '--db' && argv[i + 1]) args.dbPath = argv[++i];
    else if (a === '--interval' && argv[i + 1]) args.intervalMs = Number(argv[++i]);
  }
  return args;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cli = parseCliArgs(process.argv.slice(2));
  const cfg = loadV2Config({
    ...(cli.dbPath ? { dbPath: cli.dbPath } : {}),
    ...(Number.isFinite(cli.intervalMs) ? { tickIntervalMs: cli.intervalMs } : {}),
  });
  const { db, dbPath } = openDatabase({ cfg });

  if (cli.summary) {
    const summary = buildMorningSummary(db, { cfg });
    console.log(formatMorningSummary(summary));
    db.close();
    process.exit(0);
  }

  const daemon = new TylerDaemon({
    db,
    cfg,
    dryRun: cli.dryRun,
    nightShiftOnly: cli.nightShiftOnly,
  });

  daemon.start();
  console.log(
    `[tyler-v2-daemon] started (${cli.dryRun ? 'DRY-RUN' : 'LIVE'}) · db=${dbPath} · gates=${cfg.safetyGates.join(',')}`
  );

  const first = await daemon.tick();
  console.log('[tyler-v2-daemon] tick:', JSON.stringify(first));

  if (cli.once) {
    await daemon.stop('once_complete');
    db.close();
    process.exit(0);
  }

  daemon.timer = setInterval(async () => {
    const res = await daemon.tick();
    console.log('[tyler-v2-daemon] tick:', JSON.stringify(res));
  }, cfg.tickIntervalMs);

  const shutdown = async (sig) => {
    await daemon.stop(sig);
    db.close();
    process.exit(0);
  };
  process.on('SIGINT', () => { void shutdown('SIGINT'); });
  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
}

// Tyler Tower v2 — Daemon & Server Supervisor (Tray On/Off State + Crash Recovery)
// Persists `daemon_enabled` in SQLite settings so the tray/UI switch survives reboots.
// Ships with --dry-run mode.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadV2Config, ROOT } from './config.mjs';
import { appendLog, getSetting, nowIso, openDatabase, setSetting } from './db.mjs';

export function getSupervisorState(db) {
  return {
    daemonEnabled: Boolean(getSetting(db, 'daemon_enabled', true)),
    autostartEnabled: Boolean(getSetting(db, 'autostart_enabled', false)),
    lastBootAt: getSetting(db, 'supervisor_last_boot', null),
  };
}

export function setDaemonSwitch(db, enabled, { dryRun = false, actor = 'tray-switch' } = {}) {
  const next = Boolean(enabled);
  const prev = Boolean(getSetting(db, 'daemon_enabled', true));
  if (!dryRun) {
    setSetting(db, 'daemon_enabled', next, actor);
    appendLog(db, {
      entityType: 'supervisor',
      entityId: 'night-shift-switch',
      event: next ? 'daemon_switched_on' : 'daemon_switched_off',
      fromState: prev ? 'on' : 'off',
      toState: next ? 'on' : 'off',
      actor,
      ts: nowIso(),
    });
  }
  return { dryRun, prev, next };
}

export class TowerSupervisor {
  constructor({ db, cfg, dryRun = false, logger = console }) {
    this.db = db;
    this.cfg = cfg;
    this.dryRun = dryRun;
    this.logger = logger;
    this.server = null;
    this.daemon = null;
    this.stopping = false;
  }

  planProcesses() {
    const state = getSupervisorState(this.db);
    return {
      server: { script: path.join(ROOT, 'serve.mjs'), shouldRun: true },
      daemon: {
        script: path.join(ROOT, 'v2', 'daemon.mjs'),
        args: this.dryRun ? ['--dry-run'] : [],
        shouldRun: state.daemonEnabled,
      },
    };
  }

  spawnManaged(name, scriptPath, args = []) {
    if (this.dryRun) {
      this.logger.log(`[supervisor DRY-RUN] would spawn ${name}: node ${scriptPath} ${args.join(' ')}`);
      return null;
    }
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: ROOT,
      stdio: 'inherit',
      windowsHide: true,
    });
    child.on('exit', (code) => {
      if (!this.stopping) {
        appendLog(this.db, {
          entityType: 'supervisor',
          entityId: name,
          event: 'child_exited',
          actor: 'supervisor',
          detail: { code },
        });
      }
    });
    return child;
  }

  start() {
    const plan = this.planProcesses();
    if (!this.dryRun) {
      setSetting(this.db, 'supervisor_last_boot', nowIso(), 'supervisor');
    }
    this.server = this.spawnManaged('server', plan.server.script);
    if (plan.daemon.shouldRun) {
      this.daemon = this.spawnManaged('daemon', plan.daemon.script, plan.daemon.args);
    }
    return plan;
  }

  stop() {
    this.stopping = true;
    for (const c of [this.daemon, this.server]) {
      if (c && !c.killed) {
        try { c.kill(); } catch {}
      }
    }
    this.daemon = null;
    this.server = null;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes('--dry-run');
  const once = argv.includes('--once');
  const statusOnly = argv.includes('--status');
  const toggleIdx = argv.indexOf('--toggle');

  const cfg = loadV2Config();
  const { db } = openDatabase({ cfg });

  if (toggleIdx >= 0 && argv[toggleIdx + 1]) {
    const val = argv[toggleIdx + 1].toLowerCase() === 'on' || argv[toggleIdx + 1] === 'true';
    const res = setDaemonSwitch(db, val, { dryRun });
    console.log(JSON.stringify(res, null, 2));
    db.close();
    process.exit(0);
  }

  if (statusOnly) {
    console.log(JSON.stringify(getSupervisorState(db), null, 2));
    db.close();
    process.exit(0);
  }

  const sup = new TowerSupervisor({ db, cfg, dryRun });
  const plan = sup.start();
  if (dryRun || once) {
    console.log(JSON.stringify({ dryRun, plan }, null, 2));
    sup.stop();
    db.close();
    process.exit(0);
  }

  const shutdown = () => {
    sup.stop();
    db.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

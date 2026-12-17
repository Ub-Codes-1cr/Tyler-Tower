// Tyler Tower v2 — Windows Login Autostart Helper (HKCU\...\Run)
// Ships with --dry-run mode. Ensures Tyler Tower survives Windows reboots.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadV2Config, ROOT } from './config.mjs';
import { appendLog, nowIso, openDatabase, setSetting } from './db.mjs';

export const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
export const ENTRY_NAME = 'TylerTowerSupervisor';

export function buildAutostartCommand(rootDir = ROOT) {
  const supervisor = path.join(rootDir, 'v2', 'supervisor.mjs');
  return `"${process.execPath}" "${supervisor}" --minimized`;
}

export function getWindowsAutostartStatus() {
  if (process.platform !== 'win32') {
    return { supported: false, enabled: false, reason: `platform=${process.platform}` };
  }
  const res = spawnSync('reg.exe', ['query', RUN_KEY, '/v', ENTRY_NAME], { encoding: 'utf8' });
  if (res.status !== 0) {
    return { supported: true, enabled: false, command: null };
  }
  const line = (res.stdout || '').split(/\r?\n/).find((l) => l.includes(ENTRY_NAME)) || '';
  return { supported: true, enabled: true, command: line.trim() };
}

export function configureWindowsAutostart({
  enable = true,
  dryRun = false,
  db = null,
  rootDir = ROOT,
} = {}) {
  const command = buildAutostartCommand(rootDir);
  const args = enable
    ? ['add', RUN_KEY, '/v', ENTRY_NAME, '/t', 'REG_SZ', '/d', command, '/f']
    : ['delete', RUN_KEY, '/v', ENTRY_NAME, '/f'];

  if (dryRun || process.platform !== 'win32') {
    if (db && !dryRun) {
      setSetting(db, 'autostart_enabled', enable, 'autostart');
    }
    return {
      ok: true,
      dryRun,
      platform: process.platform,
      action: enable ? 'would_enable_autostart' : 'would_disable_autostart',
      regArgs: args,
      command,
    };
  }

  const res = spawnSync('reg.exe', args, { encoding: 'utf8' });
  if (res.status !== 0 && enable) {
    throw new Error(`reg.exe failed: ${res.stderr || res.stdout}`);
  }
  if (db) {
    setSetting(db, 'autostart_enabled', enable, 'autostart');
    appendLog(db, {
      entityType: 'system',
      entityId: 'windows-autostart',
      event: enable ? 'autostart_enabled' : 'autostart_disabled',
      actor: 'autostart',
      detail: { command },
      ts: nowIso(),
    });
  }
  return { ok: true, dryRun: false, enabled: enable, command };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes('--dry-run');
  const cmd = argv.find((a) => ['status', 'enable', 'disable'].includes(a)) || 'status';

  const cfg = loadV2Config();
  const { db } = openDatabase({ cfg });
  try {
    if (cmd === 'status') {
      console.log(JSON.stringify(getWindowsAutostartStatus(), null, 2));
    } else {
      const res = configureWindowsAutostart({
        enable: cmd === 'enable',
        dryRun,
        db,
      });
      console.log(JSON.stringify(res, null, 2));
    }
  } finally {
    db.close();
  }
}

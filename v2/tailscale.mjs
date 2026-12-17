// Tyler Tower v2 — Tailscale Networking & Remote Device Access (Phase 4)
// Single tower server runs 24x7 on the Legion (SQLite source of truth).
// PC, phones, and iPhone open the real tower over Tailscale.
// Ships with --dry-run mode.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { loadV2Config } from './config.mjs';
import { appendLog, getSetting, nowIso, openDatabase, setSetting } from './db.mjs';

const TAILSCALE_PATHS = [
  'tailscale',
  'C:\\Program Files\\Tailscale\\tailscale.exe',
];

export function findTailscaleBin() {
  for (const candidate of TAILSCALE_PATHS) {
    if (candidate === 'tailscale') {
      const probe = spawnSync('tailscale', ['version'], { encoding: 'utf8' });
      if (probe.status === 0) return 'tailscale';
    } else if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function getTailscaleInfo({ port = 4520 } = {}) {
  const bin = findTailscaleBin();
  if (!bin) {
    return {
      installed: false,
      running: false,
      tailscaleIp: null,
      dnsName: null,
      urls: [],
      installHint: 'winget install Tailscale.Tailscale',
    };
  }

  const ipRes = spawnSync(bin, ['ip', '-4'], { encoding: 'utf8' });
  const tailscaleIp = ipRes.status === 0 ? (ipRes.stdout || '').trim().split(/\r?\n/)[0] || null : null;

  let dnsName = null;
  let running = Boolean(tailscaleIp);
  const statusRes = spawnSync(bin, ['status', '--json'], { encoding: 'utf8' });
  if (statusRes.status === 0 && statusRes.stdout) {
    try {
      const parsed = JSON.parse(statusRes.stdout);
      running = parsed?.BackendState === 'Running';
      const selfDns = parsed?.Self?.DNSName;
      if (selfDns) dnsName = selfDns.replace(/\.$/, '');
    } catch {}
  }

  const urls = [];
  if (tailscaleIp) urls.push(`http://${tailscaleIp}:${port}`);
  if (dnsName) urls.push(`https://${dnsName}`);

  return {
    installed: true,
    running,
    tailscaleIp,
    dnsName,
    urls,
    bindHost: tailscaleIp || '0.0.0.0',
  };
}

export function configureTailscaleServe({
  port = 4520,
  dryRun = false,
  db = null,
} = {}) {
  const info = getTailscaleInfo({ port });
  const serveCmdArgs = ['serve', '--bg', String(port)];

  if (dryRun || !info.installed) {
    return {
      ok: info.installed,
      dryRun,
      info,
      plannedCommand: `tailscale ${serveCmdArgs.join(' ')}`,
      reason: info.installed ? 'dry_run' : 'Tailscale CLI not installed on this machine yet',
    };
  }

  const bin = findTailscaleBin();
  const res = spawnSync(bin, serveCmdArgs, { encoding: 'utf8' });
  if (db) {
    setSetting(db, 'tailscale_serve', {
      port,
      tailscaleIp: info.tailscaleIp,
      dnsName: info.dnsName,
      urls: info.urls,
      configuredAt: nowIso(),
    }, 'tailscale');
    appendLog(db, {
      entityType: 'network',
      entityId: 'tailscale',
      event: res.status === 0 ? 'tailscale_serve_enabled' : 'tailscale_serve_failed',
      actor: 'tailscale',
      detail: { port, urls: info.urls, stderr: (res.stderr || '').slice(0, 300) },
    });
  }
  return {
    ok: res.status === 0,
    dryRun: false,
    info,
    stdout: res.stdout,
    stderr: res.stderr,
  };
}

export function isTailscaleIp(remoteAddress = '') {
  const ip = String(remoteAddress || '').replace(/^::ffff:/, '');
  if (ip === '127.0.0.1' || ip === '::1') return true;
  // Tailscale CGNAT range: 100.64.0.0/10 (100.64.0.0 - 100.127.255.255)
  const parts = ip.split('.').map(Number);
  if (parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) {
    return true;
  }
  return false;
}

export function ensureWorkerToken(db) {
  let token = getSetting(db, 'worker_shared_token', null);
  if (!token) {
    token = `ttw_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
    setSetting(db, 'worker_shared_token', token, 'tailscale');
  }
  return token;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes('--dry-run');
  const cmd = argv.find((a) => ['status', 'serve'].includes(a)) || 'status';
  const cfg = loadV2Config();
  const { db } = openDatabase({ cfg });
  try {
    if (cmd === 'serve') {
      console.log(JSON.stringify(configureTailscaleServe({ port: cfg.port, dryRun, db }), null, 2));
    } else {
      console.log(JSON.stringify(getTailscaleInfo({ port: cfg.port }), null, 2));
    }
  } finally {
    db.close();
  }
}

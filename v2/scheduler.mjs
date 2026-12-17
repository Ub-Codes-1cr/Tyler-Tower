// Tyler Tower v2 — Phase 8F scheduler: fires due reminders and checks standing
// page watches. Started once by serve.mjs on the server's clock; tests call
// tickScheduler directly with a fixed `now` and a fake notifier.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { logAction } from './db.mjs';

const WATCH_INTERVAL_MS = 5 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10000;
const MAX_PAGE_CHARS = 200000;

export function extractPageText(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_PAGE_CHARS);
}

export function hashPageText(text) {
  return createHash('sha256').update(String(text || '')).digest('hex').slice(0, 16);
}

export async function snapshotUrl(url) {
  const res = await fetch(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: { 'user-agent': 'TylerTower/8F (local watch)' },
  });
  const body = await res.text();
  if (res.status >= 400) throw new Error(`HTTP ${res.status}`);
  const text = extractPageText(body);
  return { hash: hashPageText(text), chars: text.length };
}

export async function tickScheduler({ db, now = new Date(), notify = () => {} } = {}) {
  const ts = now.toISOString();
  const fired = [];

  const due = db.prepare(
    "SELECT * FROM reminders WHERE status = 'active' AND due_at <= ? ORDER BY due_at LIMIT 20"
  ).all(ts);
  for (const r of due) {
    logAction(db, {
      tool: 'reminder.fire',
      inputSummary: r.title,
      approvalLevel: 'R',
      status: 'ok',
      result: `due ${r.due_at}`,
      ts,
    });
    if (r.repeat === 'once') {
      db.prepare("UPDATE reminders SET status = 'done', fired_at = ? WHERE id = ?").run(ts, r.id);
    } else {
      const step = r.repeat === 'daily' ? 86400000 : 7 * 86400000;
      let next = new Date(r.due_at).getTime();
      while (next <= now.getTime()) next += step;
      db.prepare('UPDATE reminders SET due_at = ?, fired_at = ? WHERE id = ?').run(new Date(next).toISOString(), ts, r.id);
    }
    fired.push(r.id);
    try { notify({ title: 'Reminder', body: r.title }); } catch {}
  }

  const cutoff = new Date(now.getTime() - WATCH_INTERVAL_MS).toISOString();
  const watches = db.prepare(`
    SELECT * FROM watches
    WHERE status = 'active' AND (last_checked_at IS NULL OR last_checked_at <= ?)
    ORDER BY (last_checked_at IS NOT NULL), last_checked_at
    LIMIT 10
  `).all(cutoff);
  const changes = [];
  for (const w of watches) {
    const label = w.label || w.url;
    try {
      const snap = await snapshotUrl(w.url);
      if (!w.last_hash) {
        db.prepare('UPDATE watches SET last_hash = ?, last_checked_at = ? WHERE id = ?').run(snap.hash, ts, w.id);
        logAction(db, {
          tool: 'watch.check',
          inputSummary: label,
          approvalLevel: 'R',
          status: 'ok',
          result: `baseline set (${snap.chars} chars)`,
          ts,
        });
      } else if (snap.hash !== w.last_hash) {
        db.prepare('UPDATE watches SET last_hash = ?, last_checked_at = ?, last_changed_at = ? WHERE id = ?')
          .run(snap.hash, ts, ts, w.id);
        logAction(db, {
          tool: 'watch.change',
          inputSummary: label,
          approvalLevel: 'R',
          status: 'ok',
          result: `${label} changed (${snap.chars} chars)`,
          ts,
        });
        try { notify({ title: 'Watcher', body: `${label} changed` }); } catch {}
        changes.push(w.id);
      } else {
        db.prepare('UPDATE watches SET last_checked_at = ? WHERE id = ?').run(ts, w.id);
      }
    } catch (err) {
      db.prepare('UPDATE watches SET last_checked_at = ? WHERE id = ?').run(ts, w.id);
      logAction(db, {
        tool: 'watch.check',
        inputSummary: label,
        approvalLevel: 'R',
        status: 'error',
        result: String(err?.message || err).slice(0, 200),
        ts,
      });
    }
  }

  return { fired, changes };
}

// Windows toast without extra packages: a temporary tray balloon.
export function defaultNotify({ title, body }) {
  if (process.platform !== 'win32') {
    console.log(`[notify] ${title}: ${body}`);
    return;
  }
  const esc = (s) => String(s).replace(/\r?\n/g, ' ').replace(/'/g, "''");
  const script = [
    'Add-Type -AssemblyName System.Windows.Forms',
    'Add-Type -AssemblyName System.Drawing',
    '$n = New-Object System.Windows.Forms.NotifyIcon',
    '$n.Icon = [System.Drawing.SystemIcons]::Information',
    '$n.Visible = $true',
    `$n.ShowBalloonTip(8000, '${esc(title)}', '${esc(body)}', 'Info')`,
    'Start-Sleep -Seconds 9',
    '$n.Dispose()',
  ].join('; ');
  try {
    const p = spawn('powershell', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', script], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    p.unref();
  } catch {}
}

export function startScheduler({ db, intervalMs = 30000, notify = defaultNotify } = {}) {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      const res = await tickScheduler({ db, notify });
      if (res.fired.length || res.changes.length) {
        console.log(`[v2-scheduler] fired ${res.fired.length} reminder(s), ${res.changes.length} change(s)`);
      }
    } catch (err) {
      console.error('[v2-scheduler]', err.message);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(run, intervalMs);
  if (timer.unref) timer.unref();
  run();
  return { stop: () => clearInterval(timer) };
}

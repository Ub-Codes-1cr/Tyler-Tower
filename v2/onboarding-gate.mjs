// Tyler Tower v2 — 2-Day Chat Onboarding Stability Gate (Phase 5)
// Architecture #5: Instinct comes first; after 2 days (48h) of stability, add the next chat, one at a time.
import { pathToFileURL } from 'node:url';
import { loadV2Config } from './config.mjs';
import { appendLog, nowIso, openDatabase } from './db.mjs';

export const STABILITY_WINDOW_HOURS = 48;

export function checkOnboardingGate(db, chatId, {
  now = new Date(),
  stabilityHours = STABILITY_WINDOW_HOURS,
} = {}) {
  const target = db.prepare('SELECT * FROM chat_connections WHERE id = ?').get(chatId);
  if (!target) {
    return { allowed: false, reason: `Unknown chat connection "${chatId}"` };
  }
  if (target.enabled === 1) {
    return { allowed: true, alreadyEnabled: true, reason: `${chatId} is already enabled` };
  }
  if (target.onboarding_order <= 1) {
    return { allowed: true, reason: `${chatId} is #1 front door (no prior chat required)` };
  }

  const prev = db.prepare(`
    SELECT * FROM chat_connections
    WHERE onboarding_order < ?
    ORDER BY onboarding_order DESC
    LIMIT 1
  `).get(target.onboarding_order);

  if (!prev) return { allowed: true, reason: 'No predecessor chat' };

  if (prev.enabled !== 1) {
    return {
      allowed: false,
      predecessor: prev.id,
      reason: `Predecessor #${prev.onboarding_order} (${prev.id}) is not enabled yet. Onboard one chat at a time.`,
    };
  }

  const enabledLog = db.prepare(`
    SELECT ts FROM state_logs
    WHERE entity_type = 'chat' AND entity_id = ? AND event = 'chat_enabled'
    ORDER BY ts DESC LIMIT 1
  `).get(prev.id);

  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  const sinceMs = enabledLog ? Date.parse(enabledLog.ts) : NaN;
  if (!Number.isFinite(sinceMs)) {
    return {
      allowed: false,
      predecessor: prev.id,
      hoursStable: 0,
      requiredHours: stabilityHours,
      reason: `No chat_enabled timestamp recorded for predecessor "${prev.id}" yet.`,
    };
  }

  const hoursStable = (nowMs - sinceMs) / 3600000;
  if (hoursStable < stabilityHours) {
    return {
      allowed: false,
      predecessor: prev.id,
      hoursStable: Math.round(hoursStable * 10) / 10,
      requiredHours: stabilityHours,
      reason: `${prev.id} has only been enabled ${Math.floor(hoursStable)}h (< ${stabilityHours}h 2-day stability rule).`,
    };
  }

  if (prev.health === 'down') {
    return {
      allowed: false,
      predecessor: prev.id,
      reason: `Predecessor "${prev.id}" is currently unhealthy (health=down). Stabilize it before adding "${chatId}".`,
    };
  }

  return {
    allowed: true,
    predecessor: prev.id,
    hoursStable: Math.round(hoursStable * 10) / 10,
    reason: `${prev.id} has been stable for ${Math.floor(hoursStable)}h (>= ${stabilityHours}h).`,
  };
}

export function enableChatWithGate(db, chatId, {
  now = new Date(),
  dryRun = false,
  force = false,
  actor = 'onboarding-gate',
} = {}) {
  const gate = checkOnboardingGate(db, chatId, { now });
  const ts = nowIso(now);

  if (!gate.allowed && !force) {
    if (!dryRun) {
      appendLog(db, {
        entityType: 'chat',
        entityId: chatId,
        event: 'stability_gate_blocked',
        actor,
        detail: gate,
        ts,
      });
    }
    return { ok: false, dryRun, ...gate };
  }

  if (!dryRun) {
    db.prepare(`UPDATE chat_connections SET enabled = 1, last_checked_at = ? WHERE id = ?`).run(ts, chatId);
    appendLog(db, {
      entityType: 'chat',
      entityId: chatId,
      event: 'chat_enabled',
      actor,
      detail: { forced: force, ...gate },
      ts,
    });
  }

  return { ok: true, dryRun, forced: force, ...gate };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes('--dry-run');
  const force = argv.includes('--force');
  const chatId = argv.find((a) => !a.startsWith('--'));
  if (!chatId) {
    console.error('Usage: node v2/onboarding-gate.mjs <chatId> [--dry-run] [--force]');
    process.exit(1);
  }
  const cfg = loadV2Config();
  const { db } = openDatabase({ cfg });
  try {
    console.log(JSON.stringify(enableChatWithGate(db, chatId, { dryRun, force }), null, 2));
  } finally {
    db.close();
  }
}

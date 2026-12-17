// Tyler Tower v2 — Safety Gates & Soft-Delete Trash Helper
// Single configurable gate list: default ['spend_money', 'permanent_delete'].
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_SAFETY_GATES } from './config.mjs';
import { appendLog, nowIso } from './db.mjs';

const GATE_DETECTORS = [
  {
    gate: 'spend_money',
    pattern: /\b(spend|pay|payment|purchase|buy|subscribe|billing|charge card|wire transfer|invoice pay|stripe charge|ad budget increase)\b/i,
  },
  {
    gate: 'permanent_delete',
    pattern: /\b(permanent delete|permanently delete|rm -rf|drop table|empty trash|hard delete|wipe disk|purge forever)\b/i,
  },
  {
    gate: 'outbound_post',
    pattern: /\b(publish post|post publicly|tweet|send newsletter|blast email)\b/i,
  },
];

export function evaluateSafetyGate({ gateType = null, text = '', gates = DEFAULT_SAFETY_GATES } = {}) {
  const activeGates = new Set(Array.isArray(gates) ? gates : DEFAULT_SAFETY_GATES);

  if (gateType && activeGates.has(gateType)) {
    return {
      requiresApproval: true,
      gateType,
      reason: `Blocked by safety gate "${gateType}"`,
    };
  }

  const content = String(text || '');
  for (const detector of GATE_DETECTORS) {
    if (activeGates.has(detector.gate) && detector.pattern.test(content)) {
      return {
        requiresApproval: true,
        gateType: detector.gate,
        reason: `Matched safety gate "${detector.gate}"`,
      };
    }
  }

  return {
    requiresApproval: false,
    gateType: null,
    reason: null,
  };
}

export function softDeleteToTrash(targetPath, {
  trashDir,
  db = null,
  taskId = null,
  actor = 'agent',
  dryRun = false,
} = {}) {
  const resolvedTarget = path.resolve(targetPath);
  if (!fs.existsSync(resolvedTarget)) {
    return { ok: false, dryRun, reason: 'target_not_found', targetPath: resolvedTarget };
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const destPath = path.join(path.resolve(trashDir), `${stamp}-${path.basename(resolvedTarget)}`);

  if (!dryRun) {
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.renameSync(resolvedTarget, destPath);
    if (db) {
      appendLog(db, {
        entityType: 'file',
        entityId: taskId || resolvedTarget,
        event: 'soft_deleted_to_trash',
        actor,
        detail: { from: resolvedTarget, to: destPath },
        ts: nowIso(),
      });
    }
  }

  return { ok: true, dryRun, from: resolvedTarget, to: destPath };
}

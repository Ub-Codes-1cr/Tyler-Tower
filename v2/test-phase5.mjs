// Tyler Tower v2 — Phase 5 Verification Suite
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AdapterCore } from './adapters/core.mjs';
import { loadDefaultPlugins } from './adapters/registry.mjs';
import { loadV2Config } from './config.mjs';
import { appendLog, openDatabase } from './db.mjs';
import { enableChatWithGate } from './onboarding-gate.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tyler-v2-p5-'));
const dbPath = path.join(tmpDir, 'phase5.db');
const cfg = loadV2Config({ dbPath, dataDir: tmpDir });
const { db } = openDatabase({ cfg });

try {
  const plugins = loadDefaultPlugins();
  assert.equal(plugins.length, 10);
  const core = new AdapterCore({ db, cfg, plugins });
  const expectedIds = ['instinct', 'gemini', 'claude', 'openai', 'grok', 'perplexity', 'deepseek', 'mistral', 'copilot', 'local-llm'];
  for (const id of expectedIds) {
    assert.ok(core.getPlugin(id), `missing plugin ${id}`);
  }
  console.log('✓ registry: all 10 chat plugins loaded cleanly');

  // 2-day stability gate: gemini blocked until instinct has 48h enabled + healthy
  const t0 = new Date('2026-12-06T10:00:00Z');
  const r1 = enableChatWithGate(db, 'instinct', { now: t0 });
  assert.equal(r1.ok, true);

  const blockedAt12h = enableChatWithGate(db, 'gemini', { now: new Date('2026-12-06T22:00:00Z') });
  assert.equal(blockedAt12h.ok, false);
  assert.match(blockedAt12h.reason, /48h 2-day stability rule/);

  const dryAt50h = enableChatWithGate(db, 'gemini', { now: new Date('2026-12-08T12:00:00Z'), dryRun: true });
  assert.equal(dryAt50h.ok, true);
  assert.equal(db.prepare("SELECT enabled FROM chat_connections WHERE id = 'gemini'").get().enabled, 0);

  const passAt50h = enableChatWithGate(db, 'gemini', { now: new Date('2026-12-08T12:00:00Z') });
  assert.equal(passAt50h.ok, true);
  assert.equal(db.prepare("SELECT enabled FROM chat_connections WHERE id = 'gemini'").get().enabled, 1);
  console.log('✓ onboarding-gate: 48h (2-day) stability rule + dry-run verified');

  // Verify task-type routing + ranked fallback order (gemini strongest at coding -> local-llm fallback; instinct front-door for general)
  appendLog(db, { entityType: 'chat', entityId: 'local-llm', event: 'chat_enabled', ts: t0.toISOString() });
  db.prepare("UPDATE chat_connections SET enabled = 1, health = 'healthy' WHERE id IN ('gemini', 'local-llm')").run();
  const codingCandidates = core.selectCandidates({ task_type: 'coding' }).map((c) => c.id);
  assert.equal(codingCandidates[0], 'gemini');
  assert.ok(codingCandidates.indexOf('gemini') < codingCandidates.indexOf('local-llm'));
  const generalCandidates = core.selectCandidates({ task_type: 'general' }).map((c) => c.id);
  assert.equal(generalCandidates[0], 'instinct');
  console.log(`✓ routing: task-type + ranked fallback order (coding=${codingCandidates.join(' -> ')}, general=${generalCandidates.join(' -> ')})`);
} finally {
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

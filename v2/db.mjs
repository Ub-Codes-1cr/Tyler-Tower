// Tyler Tower v2 — SQLite Database Manager (node:sqlite, WAL mode, append-only state_logs)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { loadRoster } from '../roster.mjs';
import {
  DEFAULT_CHAT_SEEDS,
  loadV2Config,
} from './config.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA_PATH = path.join(HERE, 'schema.sql');

const CLOUD_SYNC_PATTERN = /(google\s*drive|my\s*drive|onedrive|dropbox|icloud)/i;

export function assertSafeDbPath(dbPath, allowUnsafeSyncPath = false) {
  if (dbPath === ':memory:' || allowUnsafeSyncPath) return;
  if (CLOUD_SYNC_PATTERN.test(dbPath)) {
    throw new Error(
      `Refusing to open live SQLite DB inside a cloud-synced folder (${dbPath}). Keep live SQLite local on the Legion.`
    );
  }
}

export function nowIso(date = new Date()) {
  return date.toISOString();
}

export function openDatabase(options = {}) {
  const cfg = options.cfg || loadV2Config(options);
  const dbPath = options.dbPath || cfg.dbPath;
  assertSafeDbPath(dbPath, options.allowUnsafeSyncPath);

  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  const schema = fs.readFileSync(SCHEMA_PATH, 'utf8');
  db.exec(schema);
  db.exec(`
    CREATE TABLE IF NOT EXISTS action_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL,
      tool TEXT NOT NULL,
      input_summary TEXT NOT NULL,
      approval_level TEXT NOT NULL CHECK (approval_level IN ('R', 'W', 'X')),
      status TEXT NOT NULL,
      result TEXT NOT NULL DEFAULT ''
    );
  `);

  // Additive column migration for pre-existing Phase 1 DBs
  const cols = db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name);
  if (!cols.includes('metadata')) {
    db.exec("ALTER TABLE tasks ADD COLUMN metadata TEXT NOT NULL DEFAULT '{}'");
  }

  if (options.seed !== false) {
    seedDefaults(db, cfg);
  }
  return { db, cfg, dbPath };
}

export function withTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const res = fn();
    db.exec('COMMIT');
    return res;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

export function appendLog(db, {
  entityType,
  entityId,
  event,
  fromState = null,
  toState = null,
  actor = 'system',
  detail = {},
  ts = nowIso(),
}) {
  const stmt = db.prepare(`
    INSERT INTO state_logs (ts, entity_type, entity_id, event, from_state, to_state, actor, detail)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const payload = typeof detail === 'string' ? detail : JSON.stringify(detail);
  return stmt.run(ts, entityType, String(entityId), event, fromState, toState, actor, payload);
}

export function getSetting(db, key, fallback = null) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  if (!row) return fallback;
  try { return JSON.parse(row.value); } catch { return row.value; }
}

export function setSetting(db, key, value, actor = 'system') {
  const ts = nowIso();
  const encoded = JSON.stringify(value);
  db.prepare(`
    INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(key, encoded, ts);
  appendLog(db, {
    entityType: 'setting',
    entityId: key,
    event: 'setting_updated',
    actor,
    detail: { key, value },
    ts,
  });
}

export function seedDefaults(db, cfg = loadV2Config()) {
  const ts = nowIso();
  const roster = loadRoster(cfg.brainPath);

  const insertAgent = db.prepare(`
    INSERT OR IGNORE INTO agents (id, name, division, desk_pod, role, skills, is_active, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const a of roster.agents) {
    insertAgent.run(
      a.id,
      a.name,
      a.department,
      a.department,
      a.role || '',
      JSON.stringify([]),
      1,
      ts
    );
  }

  const insertChat = db.prepare(`
    INSERT OR IGNORE INTO chat_connections (id, service, adapter_plugin, auth_reference, onboarding_order, enabled)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  for (const c of DEFAULT_CHAT_SEEDS) {
    insertChat.run(c.id, c.service, c.adapterPlugin, c.authReference, c.onboardingOrder, c.enabled);
  }
  // Honest health rule: Instinct stays a placeholder until INSTINCT_API_KEY is supplied and live check passes
  if (!process.env.INSTINCT_API_KEY) {
    db.prepare(`
      UPDATE chat_connections
      SET service = 'Instinct (Placeholder)', auth_reference = 'ENV:INSTINCT_API_KEY (PLACEHOLDER)', health = 'unconfigured', enabled = 0
      WHERE id = 'instinct'
    `).run();
  }

  // Seed default skills across all 6 divisions if skills table is empty
  const skillsCount = db.prepare('SELECT COUNT(*) AS c FROM skills').get().c;
  if (skillsCount === 0) {
    const seedSkills = [
      ['client-reply', 'skills/client-reply/SKILL.md', ['emails'], 'Client email drafting & tone'],
      ['inbox-triage', 'skills/inbox-triage/SKILL.md', ['emails'], 'Inbox routing & prioritisation'],
      ['vendor-comms', 'skills/vendor-comms/SKILL.md', ['emails'], 'Vendor & contractor follow-ups'],
      ['lead-enrichment', 'skills/lead-enrichment/SKILL.md', ['sales'], 'Lead enrichment & ICP scoring'],
      ['cold-outreach', 'skills/cold-outreach/SKILL.md', ['sales'], 'Outbound sequences & follow-ups'],
      ['proposal', 'skills/proposal/SKILL.md', ['sales'], 'Client proposals & pricing'],
      ['house-style', 'skills/house-style/SKILL.md', ['marketing'], 'Brand voice & visual guidelines'],
      ['content-engine', 'skills/content-engine/SKILL.md', ['marketing'], 'Reels, newsletters & social posts'],
      ['ad-creative', 'skills/ad-creative/SKILL.md', ['marketing'], 'Ad copy & creative testing'],
      ['dsa-practice', 'skills/dsa-practice/SKILL.md', ['ops'], 'DSA, Blind 75 & LeetCode workflow'],
      ['code-audit', 'skills/code-audit/SKILL.md', ['ops'], 'Repo review, QA & build verification'],
      ['local-automation', 'skills/local-automation/SKILL.md', ['ops'], 'Local scripts, SQLite & daemon ops'],
      ['invoicing', 'skills/invoicing/SKILL.md', ['fin'], 'Invoices, payouts & billing'],
      ['cash-reconcile', 'skills/cash-reconcile/SKILL.md', ['fin'], 'Cashflow & payables reconciliation'],
      ['emi-budget', 'skills/emi-budget/SKILL.md', ['fin'], 'EMI tracking & budget math'],
      ['qa-checklist', 'skills/qa-checklist/SKILL.md', ['delivery'], 'Delivery QA & launch checklist'],
      ['project-plan', 'skills/project-plan/SKILL.md', ['delivery'], 'Milestones, timelines & status'],
      ['client-report', 'skills/client-report/SKILL.md', ['delivery'], 'Client deliverables & reports'],
    ];
    const insSkill = db.prepare(`
      INSERT OR IGNORE INTO skills (id, upstream_path, division_mapping, agent_mapping, vetting_state, enabled, notes)
      VALUES (?, ?, ?, '[]', 'sandbox_passed', 1, ?)
    `);
    for (const [id, up, divs, notes] of seedSkills) {
      insSkill.run(id, up, JSON.stringify(divs), notes);
    }
  }

  const insertSetting = db.prepare(`
    INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?, ?, ?)
  `);
  insertSetting.run('safety_gates', JSON.stringify(cfg.safetyGates), ts);
  insertSetting.run('model_fallback_order', JSON.stringify(cfg.modelFallbackOrder), ts);
  insertSetting.run('challenge_target', JSON.stringify(cfg.challengeTarget), ts);
  insertSetting.run('schema_version', JSON.stringify(2), ts);

  // If roster-25.json exists and active_agents isn't configured in settings yet, apply it
  const hasRosterSetting = db.prepare("SELECT 1 FROM settings WHERE key = 'active_agents'").get();
  const roster25Path = path.join(cfg.dataDir, 'roster-25.json');
  if (!hasRosterSetting && fs.existsSync(roster25Path)) {
    try {
      const rosterDoc = JSON.parse(fs.readFileSync(roster25Path, 'utf8'));
      applyActiveRoster(db, rosterDoc, { actor: 'seed', logEvent: false });
    } catch {}
  }
}

export function getActiveRoster(db) {
  const active = getSetting(db, 'active_agents', null);
  const benched = getSetting(db, 'benched_agents', []);
  const benchReasons = getSetting(db, 'bench_reasons', {});
  const externalAgents = getSetting(db, 'external_agents', []);
  const rows = db.prepare('SELECT id, name, division, role, is_active FROM agents ORDER BY division, id').all();
  return {
    activeIds: Array.isArray(active) ? active : rows.filter((r) => r.is_active === 1).map((r) => r.id),
    benchedIds: Array.isArray(benched) ? benched : rows.filter((r) => r.is_active === 0).map((r) => r.id),
    benchReasons: benchReasons || {},
    externalAgents: Array.isArray(externalAgents) ? externalAgents : [],
    agents: rows,
  };
}

export function applyActiveRoster(db, rosterDoc, { actor = 'settings', logEvent = true } = {}) {
  const allAgents = db.prepare('SELECT id FROM agents').all().map((r) => r.id);
  const validSet = new Set(allAgents);
  const requestedActive = Array.isArray(rosterDoc?.active) ? rosterDoc.active : [];
  const activeIds = [...new Set(requestedActive.map((id) => String(id).trim()).filter((id) => validSet.has(id)))];
  const activeSet = new Set(activeIds);
  const benchedIds = allAgents.filter((id) => !activeSet.has(id));
  const ts = nowIso();

  withTransaction(db, () => {
    const upd = db.prepare('UPDATE agents SET is_active = ?, updated_at = ? WHERE id = ?');
    for (const id of allAgents) {
      upd.run(activeSet.has(id) ? 1 : 0, ts, id);
    }
    const upsertSetting = db.prepare(`
      INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `);
    upsertSetting.run('active_agents', JSON.stringify(activeIds), ts);
    upsertSetting.run('benched_agents', JSON.stringify(benchedIds), ts);
    if (rosterDoc?.benchReasons) {
      upsertSetting.run('bench_reasons', JSON.stringify(rosterDoc.benchReasons), ts);
    }
    if (Array.isArray(rosterDoc?.external_agents_named_by_user)) {
      upsertSetting.run('external_agents', JSON.stringify(rosterDoc.external_agents_named_by_user), ts);
    }
    if (logEvent) {
      appendLog(db, {
        entityType: 'roster',
        entityId: 'active-25',
        event: 'roster_updated',
        actor,
        detail: {
          activeCount: activeIds.length,
          benchedCount: benchedIds.length,
          activeIds,
        },
        ts,
      });
    }
  });

  return getActiveRoster(db);
}

export function setActiveRoster(db, activeIds, actor = 'settings') {
  const existingReasons = getSetting(db, 'bench_reasons', {});
  const existingExternal = getSetting(db, 'external_agents', []);
  return applyActiveRoster(
    db,
    {
      active: activeIds,
      benchReasons: existingReasons,
      external_agents_named_by_user: existingExternal,
    },
    { actor, logEvent: true }
  );
}

export function importItchProblems(db, itchDoc, { dryRun = false, actor = 'importer' } = {}) {
  const problems = Array.isArray(itchDoc?.problems) ? itchDoc.problems : [];
  const source = String(itchDoc?.source || '');
  const ts = nowIso();
  const filled = problems.filter((p) => p.problem !== null && String(p.problem || '').trim() !== '');
  const emptySlots = problems.length - filled.length;

  if (!dryRun && problems.length) {
    const stmt = db.prepare(`
      INSERT INTO itch_problems (id, category, itch_score, problem, note, source, status, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        category = excluded.category,
        itch_score = excluded.itch_score,
        problem = excluded.problem,
        note = excluded.note,
        source = excluded.source,
        status = CASE WHEN itch_problems.status IN ('queued', 'done') THEN itch_problems.status ELSE excluded.status END,
        updated_at = excluded.updated_at
    `);
    withTransaction(db, () => {
      for (const p of problems) {
        const hasProblem = p.problem !== null && String(p.problem || '').trim() !== '';
        stmt.run(
          String(p.id),
          p.category ? String(p.category) : null,
          Number.isFinite(Number(p.itchScore)) ? Number(p.itchScore) : null,
          hasProblem ? String(p.problem) : null,
          String(p.note || ''),
          source,
          hasProblem ? 'open' : 'empty_slot',
          ts
        );
      }
      appendLog(db, {
        entityType: 'itch',
        entityId: 'itch-problems',
        event: 'itch_imported',
        actor,
        detail: {
          totalSlots: problems.length,
          populated: filled.length,
          emptySlots,
          source,
        },
        ts,
      });
    });
  }

  return {
    dryRun,
    totalSlots: problems.length,
    populated: filled.length,
    emptySlots,
    source,
  };
}

export function logAction(db, {
  tool,
  inputSummary = '',
  approvalLevel = 'R',
  status = 'ok',
  result = '',
  ts = nowIso(),
}) {
  db.prepare(`
    INSERT INTO action_logs (ts, tool, input_summary, approval_level, status, result)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(ts, String(tool), String(inputSummary).slice(0, 400), approvalLevel, String(status), String(result).slice(0, 1000));
  return db.prepare('SELECT * FROM action_logs WHERE id = last_insert_rowid()').get();
}

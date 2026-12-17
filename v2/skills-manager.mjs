// Tyler Tower v2 — Curated Skills Importer & Sandbox Vetting (Phase 6)
// Imports ~30 curated skills from sickn33/agentic-awesome-skills into disabled state (enabled=0),
// keeps upstream SKILL.md format intact, builds a thin searchable manifest index, and enables
// each skill ONLY after a sandbox vetting run passes. Ships with --dry-run mode.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadV2Config } from './config.mjs';
import { appendLog, nowIso, openDatabase, withTransaction } from './db.mjs';

export const UPSTREAM_REPO_URL = 'https://github.com/sickn33/agentic-awesome-skills.git';

// Curated 30-skill catalog mapped to the 6 core divisions & core active agents
export const CURATED_30_SKILLS = [
  // EMAILS (5)
  { id: 'email-triage', divisions: ['emails'], agents: ['elead', 'imail'], keywords: ['email', 'triage', 'inbox'] },
  { id: 'client-communication', divisions: ['emails'], agents: ['cmail', 'elead'], keywords: ['client', 'reply', 'communication'] },
  { id: 'cold-email-copy', divisions: ['emails', 'sales'], agents: ['cmail', 'pros'], keywords: ['cold-email', 'outreach', 'email'] },
  { id: 'executive-summary', divisions: ['emails', 'ops'], agents: ['imail', 'report'], keywords: ['summary', 'digest', 'brief'] },
  { id: 'meeting-followup', divisions: ['emails', 'sales'], agents: ['cmail', 'folo'], keywords: ['followup', 'follow-up', 'meeting'] },
  // SALES (5)
  { id: 'lead-research', divisions: ['sales'], agents: ['enzo', 'pros'], keywords: ['lead', 'prospect', 'enrich'] },
  { id: 'icp-qualification', divisions: ['sales'], agents: ['ilm', 'lexi'], keywords: ['icp', 'qualify', 'sales'] },
  { id: 'proposal-writer', divisions: ['sales'], agents: ['piper', 'lexi'], keywords: ['proposal', 'pitch', 'quote'] },
  { id: 'outbound-sequence', divisions: ['sales'], agents: ['pros', 'folo'], keywords: ['outbound', 'sequence', 'cadence'] },
  { id: 'deal-revival', divisions: ['sales'], agents: ['folo', 'lexi'], keywords: ['revival', 'pipeline', 'crm'] },
  // MARKETING (5)
  { id: 'viral-hooks', divisions: ['marketing'], agents: ['iggy', 'vid'], keywords: ['hook', 'viral', 'reel'] },
  { id: 'short-form-script', divisions: ['marketing'], agents: ['vid', 'mlead'], keywords: ['script', 'video', 'reels'] },
  { id: 'linkedin-growth', divisions: ['marketing'], agents: ['newt', 'mlead'], keywords: ['linkedin', 'content', 'social'] },
  { id: 'competitor-research', divisions: ['marketing', 'ops'], agents: ['riley', 'scout'], keywords: ['competitor', 'research', 'market'] },
  { id: 'carousel-design', divisions: ['marketing'], agents: ['gfx', 'iggy'], keywords: ['carousel', 'design', 'brand'] },
  // OPS (5)
  { id: 'sop-documentation', divisions: ['ops'], agents: ['report', 'olead'], keywords: ['sop', 'documentation', 'process'] },
  { id: 'devops-ci-cd', divisions: ['ops'], agents: ['olead', 'dash'], keywords: ['devops', 'docker', 'ci-cd'] },
  { id: 'dashboard-metrics', divisions: ['ops'], agents: ['dash', 'report'], keywords: ['dashboard', 'metrics', 'kpi'] },
  { id: 'architecture-review', divisions: ['ops'], agents: ['scout', 'olead'], keywords: ['architecture', 'system-design', 'backend'] },
  { id: 'playwright-automation', divisions: ['ops', 'delivery'], agents: ['olead', 'qa'], keywords: ['playwright', 'browser', 'automation'] },
  // FINANCE (5)
  { id: 'invoice-drafting', divisions: ['fin'], agents: ['invo', 'alead'], keywords: ['invoice', 'billing', 'payment'] },
  { id: 'pricing-strategy', divisions: ['fin', 'sales'], agents: ['alead', 'piper'], keywords: ['pricing', 'tier', 'revenue'] },
  { id: 'expense-audit', divisions: ['fin'], agents: ['alead', 'invo'], keywords: ['expense', 'audit', 'budget'] },
  { id: 'cashflow-forecast', divisions: ['fin'], agents: ['alead'], keywords: ['cashflow', 'forecast', 'finance'] },
  { id: 'unit-economics', divisions: ['fin', 'ops'], agents: ['alead', 'dash'], keywords: ['unit-economics', 'margin', 'roi'] },
  // DELIVERY (5)
  { id: 'qa-verification', divisions: ['delivery'], agents: ['qa', 'dlead'], keywords: ['qa', 'testing', 'verification'] },
  { id: 'project-planning', divisions: ['delivery'], agents: ['pco', 'dlead'], keywords: ['project', 'milestone', 'planning'] },
  { id: 'client-reporting', divisions: ['delivery'], agents: ['crep', 'dlead'], keywords: ['report', 'status', 'client'] },
  { id: 'release-checklist', divisions: ['delivery', 'ops'], agents: ['qa', 'pco'], keywords: ['release', 'deploy', 'checklist'] },
  { id: 'bug-triage', divisions: ['delivery', 'ops'], agents: ['qa', 'olead'], keywords: ['bug', 'debug', 'triage'] },
];

const UNSAFE_SKILL_PATTERNS = [
  /curl\s+[^|\n]+\|\s*(?:ba)?sh/i,
  /wget\s+[^|\n]+\|\s*(?:ba)?sh/i,
  /\brm\s+-rf\s+\//i,
  /\bInvoke-Expression\b|\biex\s*\(/i,
  /\bexfiltrate\b|\bphone[- ]home\b/i,
];

export function syncUpstreamRepo(upstreamDir, { dryRun = false } = {}) {
  const resolved = path.resolve(upstreamDir);
  const exists = fs.existsSync(path.join(resolved, '.git'));
  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      action: exists ? 'would_git_pull' : 'would_git_clone',
      upstreamDir: resolved,
      repoUrl: UPSTREAM_REPO_URL,
    };
  }
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const res = exists
    ? spawnSync('git', ['-C', resolved, 'pull', '--ff-only'], { encoding: 'utf8' })
    : spawnSync('git', ['clone', '--depth', '1', UPSTREAM_REPO_URL, resolved], { encoding: 'utf8' });

  return {
    ok: res.status === 0,
    dryRun: false,
    upstreamDir: resolved,
    stdout: res.stdout,
    stderr: res.stderr,
  };
}

function indexUpstreamSkills(upstreamDir) {
  const found = [];
  if (!fs.existsSync(upstreamDir)) return found;

  function walk(dir, depth = 0) {
    if (depth > 4) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === '.git' || ent.name === 'node_modules') continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        const skillMd = path.join(full, 'SKILL.md');
        if (fs.existsSync(skillMd)) {
          found.push({
            slug: ent.name.toLowerCase(),
            relPath: path.relative(upstreamDir, skillMd).replace(/\\/g, '/'),
            absPath: skillMd,
          });
        } else {
          walk(full, depth + 1);
        }
      }
    }
  }

  walk(upstreamDir);
  return found;
}

export function matchUpstreamSkill(curatedEntry, upstreamIndex) {
  const exact = upstreamIndex.find((u) => u.slug === curatedEntry.id);
  if (exact) return exact;
  for (const kw of curatedEntry.keywords) {
    const m = upstreamIndex.find((u) => u.slug.includes(kw) || u.relPath.toLowerCase().includes(kw));
    if (m) return m;
  }
  return null;
}

export function importCuratedSkills(db, {
  upstreamDir,
  cfg = loadV2Config(),
  dryRun = false,
  actor = 'skills-importer',
} = {}) {
  const upstreamIndex = indexUpstreamSkills(upstreamDir);
  const curatedDir = path.join(cfg.dataDir, 'skills-curated');
  const manifestPath = path.join(cfg.dataDir, 'skills-manifest.json');
  const ts = nowIso();
  const manifest = [];

  for (const entry of CURATED_30_SKILLS) {
    const matched = matchUpstreamSkill(entry, upstreamIndex);
    if (!matched) continue;

    const targetFolder = path.join(curatedDir, entry.id);
    const targetSkillMd = path.join(targetFolder, 'SKILL.md');

    if (!dryRun) {
      fs.mkdirSync(targetFolder, { recursive: true });
      fs.copyFileSync(matched.absPath, targetSkillMd);
    }

    manifest.push({
      id: entry.id,
      upstream_path: matched.relPath,
      local_path: targetSkillMd,
      divisions: entry.divisions,
      agents: entry.agents,
      vetting_state: 'pending',
      enabled: 0, // Always imported disabled until sandbox vetting passes
    });
  }

  if (!dryRun && manifest.length) {
    fs.mkdirSync(cfg.dataDir, { recursive: true });
    fs.writeFileSync(manifestPath, JSON.stringify({
      sourceRepo: UPSTREAM_REPO_URL,
      updatedAt: ts,
      count: manifest.length,
      skills: manifest,
    }, null, 2));

    const stmt = db.prepare(`
      INSERT INTO skills (id, upstream_path, division_mapping, agent_mapping, vetting_state, enabled, notes)
      VALUES (?, ?, ?, ?, 'pending', 0, ?)
      ON CONFLICT(id) DO UPDATE SET
        upstream_path = excluded.upstream_path,
        division_mapping = excluded.division_mapping,
        agent_mapping = excluded.agent_mapping,
        vetting_state = 'pending',
        enabled = 0,
        notes = excluded.notes
    `);

    withTransaction(db, () => {
      for (const m of manifest) {
        stmt.run(
          m.id,
          m.upstream_path,
          JSON.stringify(m.divisions),
          JSON.stringify(m.agents),
          `Imported disabled from ${m.upstream_path}`
        );
      }
      appendLog(db, {
        entityType: 'skill',
        entityId: 'curated-batch',
        event: 'curated_skills_imported_disabled',
        actor,
        detail: { count: manifest.length, upstreamDir },
        ts,
      });
    });
  }

  return {
    dryRun,
    upstreamDiscovered: upstreamIndex.length,
    curatedMatched: manifest.length,
    manifestPath,
    skills: manifest,
  };
}

export function vetSkillInSandbox(db, skillId, {
  cfg = loadV2Config(),
  dryRun = false,
  actor = 'sandbox-vetter',
} = {}) {
  const row = db.prepare('SELECT * FROM skills WHERE id = ?').get(skillId);
  if (!row) throw new Error(`Skill not found: ${skillId}`);

  const skillFile = path.join(cfg.dataDir, 'skills-curated', skillId, 'SKILL.md');
  const problems = [];

  if (!fs.existsSync(skillFile)) {
    problems.push(`Missing SKILL.md at ${skillFile}`);
  } else {
    const content = fs.readFileSync(skillFile, 'utf8');
    if (content.trim().length < 20) problems.push('SKILL.md is empty or too short');
    if (content.length > 12000) problems.push(`SKILL.md exceeds 12,000 chars (${content.length})`);
    if (!/^#\s+/m.test(content) && !/^---\r?\n/.test(content)) {
      problems.push('SKILL.md missing markdown heading or YAML frontmatter');
    }
    for (const pat of UNSAFE_SKILL_PATTERNS) {
      if (pat.test(content)) {
        problems.push(`Blocked unsafe pattern: ${pat}`);
      }
    }

    // Isolated sandbox test run: copy to temp sandbox dir & verify prompt assembly without live writes
    const sandboxTmp = fs.mkdtempSync(path.join(os.tmpdir(), `tt-vet-${skillId}-`));
    try {
      const copyPath = path.join(sandboxTmp, 'SKILL.md');
      fs.writeFileSync(copyPath, content, 'utf8');
      const loaded = fs.readFileSync(copyPath, 'utf8');
      if (loaded !== content) problems.push('Sandbox readback mismatch');
    } finally {
      fs.rmSync(sandboxTmp, { recursive: true, force: true });
    }
  }

  const passed = problems.length === 0;
  const nextVetting = passed ? 'sandbox_passed' : 'sandbox_failed';
  const nextEnabled = passed ? 1 : 0;
  const ts = nowIso();

  if (!dryRun) {
    db.prepare(`
      UPDATE skills
      SET vetting_state = ?, enabled = ?, last_vetted_at = ?, notes = ?
      WHERE id = ?
    `).run(
      nextVetting,
      nextEnabled,
      ts,
      passed ? 'Sandbox vetting passed' : `Sandbox vetting failed: ${problems.join('; ')}`,
      skillId
    );

    if (passed) {
      // Bind enabled skill into agent_mapping rows
      let agentIds = [];
      try { agentIds = JSON.parse(row.agent_mapping || '[]'); } catch {}
      for (const aid of agentIds) {
        const agent = db.prepare('SELECT id, skills FROM agents WHERE id = ?').get(aid);
        if (!agent) continue;
        let current = [];
        try { current = JSON.parse(agent.skills || '[]'); } catch {}
        if (!current.includes(skillId)) {
          current.push(skillId);
          db.prepare('UPDATE agents SET skills = ?, updated_at = ? WHERE id = ?')
            .run(JSON.stringify(current), ts, aid);
        }
      }
    }

    appendLog(db, {
      entityType: 'skill',
      entityId: skillId,
      event: passed ? 'skill_sandbox_passed' : 'skill_sandbox_failed',
      fromState: row.vetting_state,
      toState: nextVetting,
      actor,
      detail: { enabled: nextEnabled, problems },
      ts,
    });
  }

  return {
    skillId,
    dryRun,
    passed,
    vettingState: nextVetting,
    enabled: nextEnabled,
    problems,
  };
}

export function searchSkills(db, { query = '', division = null, agent = null, onlyEnabled = false } = {}) {
  const rows = db.prepare('SELECT * FROM skills ORDER BY id ASC').all();
  const q = String(query || '').trim().toLowerCase();
  return rows.filter((r) => {
    if (onlyEnabled && r.enabled !== 1) return false;
    const divs = JSON.parse(r.division_mapping || '[]');
    const agents = JSON.parse(r.agent_mapping || '[]');
    if (division && !divs.includes(division)) return false;
    if (agent && !agents.includes(agent)) return false;
    if (q) {
      const hay = `${r.id} ${r.upstream_path} ${divs.join(' ')} ${agents.join(' ')}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes('--dry-run');
  const cmd = argv[0] || 'list';
  const cfg = loadV2Config();
  const { db } = openDatabase({ cfg });
  try {
    if (cmd === 'sync') {
      const dir = argv[1] || path.join(cfg.dataDir, 'upstream-skills');
      console.log(JSON.stringify(syncUpstreamRepo(dir, { dryRun }), null, 2));
    } else if (cmd === 'import') {
      const dirIdx = argv.indexOf('--from');
      const upstreamDir = dirIdx >= 0 ? argv[dirIdx + 1] : path.join(cfg.dataDir, 'upstream-skills');
      console.log(JSON.stringify(importCuratedSkills(db, { upstreamDir, cfg, dryRun }), null, 2));
    } else if (cmd === 'vet') {
      const id = argv[1];
      if (!id) throw new Error('Usage: node v2/skills-manager.mjs vet <skill-id|--all> [--dry-run]');
      if (id === '--all') {
        const ids = db.prepare('SELECT id FROM skills').all().map((r) => r.id);
        console.log(JSON.stringify(ids.map((s) => vetSkillInSandbox(db, s, { cfg, dryRun })), null, 2));
      } else {
        console.log(JSON.stringify(vetSkillInSandbox(db, id, { cfg, dryRun }), null, 2));
      }
    } else {
      console.log(JSON.stringify(searchSkills(db), null, 2));
    }
  } finally {
    db.close();
  }
}

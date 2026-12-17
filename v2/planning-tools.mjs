// Tyler Tower v2 — Phase 8G planning + content drafts.
// plan.next / plan.week are [R]: real queue and SQLite history, no invented numbers.
// draft.* are [W]: a labelled scaffold in work/drafts/ — drafts only, nothing is sent.
import fs from 'node:fs';
import path from 'node:path';
import { resolveSafePath } from './folder-guard.mjs';
import { classifyQueueItem, getOrderedQueue } from './queue.mjs';

export class PlanningToolError extends Error {
  constructor(message, code = 'INVALID_INPUT') {
    super(message);
    this.name = 'PlanningToolError';
    this.code = code;
  }
}

export const PLANNING_TOOLS = {
  'plan.next': { level: 'R', description: 'One small next step from the real task queue' },
  'plan.week': { level: 'R', description: 'Weekly review from real task + approval history' },
  'draft.linkedin': { level: 'W', description: 'LinkedIn post scaffold (draft file)' },
  'draft.reel': { level: 'W', description: 'Short reel script scaffold (draft file)' },
  'draft.youtube': { level: 'W', description: 'YouTube titles + chapters scaffold (draft file)' },
  'draft.reply': { level: 'W', description: 'Reply variants scaffold (draft file)' },
};

export const DRAFT_KINDS = {
  'draft.linkedin': 'linkedin',
  'draft.reel': 'reel',
  'draft.youtube': 'youtube',
  'draft.reply': 'reply',
};

export function isPlanningTool(tool) {
  return Object.hasOwn(PLANNING_TOOLS, tool);
}

export function planningToolLevel(tool) {
  return PLANNING_TOOLS[tool]?.level || null;
}

export function listPlanningTools() {
  return Object.entries(PLANNING_TOOLS).map(([id, def]) => ({ id, ...def }));
}

export function summarizePlanningInput(tool, input = {}) {
  if (DRAFT_KINDS[tool]) {
    return `${DRAFT_KINDS[tool]}: ${String(input?.topic || '').slice(0, 120)}`;
  }
  return tool;
}

function draftInput(input) {
  const topic = String(input?.topic || '').trim();
  if (!topic) throw new PlanningToolError('topic is required', 'INVALID_INPUT');
  if (topic.length > 160) throw new PlanningToolError('topic is too long (max 160 chars)', 'INVALID_INPUT');
  const notes = String(input?.notes || '').trim();
  if (notes.length > 2000) throw new PlanningToolError('notes are too long (max 2000 chars)', 'INVALID_INPUT');
  return { topic, notes };
}

export function preflightPlanningTool(tool, input, allowedDir) {
  if (!isPlanningTool(tool)) throw new PlanningToolError(`Unknown planning tool: ${tool}`, 'UNKNOWN_TOOL');
  if (DRAFT_KINDS[tool]) {
    draftInput(input);
    if (input?.path) {
      const target = resolveSafePath(allowedDir, input.path);
      if (!target.toLowerCase().endsWith('.md')) throw new PlanningToolError('draft path must end in .md', 'INVALID_INPUT');
    }
  }
}

function slugify(text) {
  return String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'draft';
}

function draftContext(db) {
  const next = getOrderedQueue(db, { states: ['queued', 'in_progress', 'rate_limited'] })
    .find((t) => t.source_list !== 'system');
  const pending = db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE state = 'pending'").get().n;
  return { next, pending };
}

function header(ctx, kind, topic, notes) {
  return [
    `# ${kind} draft — ${topic}`,
    '',
    '> Status: DRAFT (scaffold). Nothing was sent. Fill the [brackets] in your own voice, then publish yourself.',
    '',
    `- Topic: ${topic}`,
    `- Created: ${new Date().toISOString()}`,
    `- Tower context: next task ${ctx.next ? `"${ctx.next.title}" (${ctx.next.division})` : '(queue empty)'}; ${ctx.pending} pending approval(s).`,
    `- Notes from you: ${notes || '(none)'}`,
    '',
  ].join('\n');
}

function linkedinBody() {
  return [
    '## Hooks (pick one, make it concrete)',
    '1. [A specific number or result from this week]',
    '2. [The problem you hit — and the turn]',
    '3. [A plain, contrarian first line]',
    '',
    '## Body',
    '- Context: [what changed]',
    '- Insight: [why it matters to the reader]',
    '- Proof: [screenshot, metric or link]',
    '',
    '## CTA',
    '[One question that invites replies]',
    '',
    '## Hashtags',
    '#[topic-tag] #[field-tag]',
    '',
  ].join('\n');
}

function reelBody() {
  return [
    '## Script (30–45 s)',
    '',
    '| Time | On screen | Voiceover |',
    '| --- | --- | --- |',
    '| 0–3 s | [hook shot] | [one line that stops the scroll] |',
    '| 3–10 s | [setup shot] | [the problem in one sentence] |',
    '| 10–30 s | [three beats] | [one point per beat] |',
    '| 30–45 s | [CTA frame] | [single ask] |',
    '',
    '## Shot list',
    '- [ ] [wide shot]',
    '- [ ] [close-up of the detail]',
    '- [ ] [end card with your handle]',
    '',
  ].join('\n');
}

function youtubeBody() {
  return [
    '## Title options (pick or merge)',
    '1. [Topic] — [outcome in 4 words]',
    '2. How I [did the thing] in [time]',
    '3. [Topic]: what nobody tells you',
    '4. [Mistake] cost me [cost] — here is the fix',
    '5. [Topic] in [N] minutes',
    '',
    '## Chapters (replace with real timestamps after editing)',
    '00:00 [Intro]',
    '00:00 [Setup]',
    '00:00 [Main section]',
    '00:00 [Result]',
    '00:00 [CTA]',
    '',
    '## Description skeleton',
    '[One paragraph: what the viewer gets.]',
    '',
    'Links:',
    '- [your link]',
    '',
  ].join('\n');
}

function replyBody() {
  return [
    '## Variants',
    '- Short: [one direct sentence]',
    '- Warm: [acknowledge, then answer]',
    '- Direct: [answer, one next step]',
    '',
    '## Guardrails',
    '- Do not send while angry; write, wait 10 minutes, reread.',
    '- Remove anything you would not say face to face.',
    '',
  ].join('\n');
}

const BODIES = {
  linkedin: linkedinBody,
  reel: reelBody,
  youtube: youtubeBody,
  reply: replyBody,
};

function buildDraft({ kind, topic, notes, ctx, pathInput, allowedDir }) {
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const relOut = pathInput || path.join('drafts', `${kind}-${slugify(topic)}-${stamp}.md`);
  const absOut = resolveSafePath(allowedDir, relOut);
  const detail = `${notes ? notes + '\n\n' : ''}${BODIES[kind]()}`;
  const body = `${header(ctx, kind, topic, notes)}${detail}`;
  return { absOut, relOut, body };
}

export function runPlanningTool({ db, allowedDir, tool, input = {} }) {
  if (!isPlanningTool(tool)) throw new PlanningToolError(`Unknown planning tool: ${tool}`, 'UNKNOWN_TOOL');

  if (tool === 'plan.next') {
    const now = new Date();
    const list = getOrderedQueue(db, {
      states: ['queued', 'in_progress', 'rate_limited'],
      now,
    }).filter((t) => t.source_list !== 'system').slice(0, 5);
    const pending = db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE state = 'pending'").get().n;
    if (!list.length) {
      return {
        status: 'ok',
        result: `Queue is empty · ${pending} pending approval(s)`,
        data: { task: null, pendingApprovals: pending },
      };
    }
    const top = list[0];
    const cls = classifyQueueItem(top, { now });
    return {
      status: 'ok',
      result: `${top.title} · ${top.division} · ${cls.tier} (${cls.reason}) · ${Math.max(1, Number(top.estimated_minutes) || 30)} min`,
      data: {
        task: {
          id: top.id,
          title: top.title,
          division: top.division,
          state: top.state,
          priority: top.priority,
          estimatedMinutes: top.estimated_minutes,
          deadline: top.deadline || null,
          tier: cls.tier,
          reason: cls.reason,
        },
        also: list.slice(1, 4).map((t) => ({ id: t.id, title: t.title, tier: classifyQueueItem(t, { now }).tier })),
        pendingApprovals: pending,
      },
    };
  }

  if (tool === 'plan.week') {
    const since = new Date(Date.now() - 7 * 86400000).toISOString();
    const done = db.prepare(
      "SELECT id, title, division, finished_at FROM tasks WHERE state = 'done' AND finished_at >= ? ORDER BY finished_at DESC LIMIT 10"
    ).all(since);
    const doneCount = db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE state = 'done' AND finished_at >= ?").get(since).n;
    const failedCount = db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE state = 'failed' AND finished_at >= ?").get(since).n;
    const queuedCount = db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE state IN ('queued', 'in_progress', 'rate_limited', 'waiting_approval') AND source_list != 'system'").get().n;
    const pendingApprovals = db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE state = 'pending'").get().n;
    const reminders = db.prepare("SELECT COUNT(*) AS n FROM reminders WHERE status = 'active'").get().n;
    return {
      status: 'ok',
      result: `${doneCount} done · ${failedCount} failed · ${queuedCount} open · ${pendingApprovals} approvals · ${reminders} reminders (last 7 days)`,
      data: {
        since,
        doneCount,
        failedCount,
        queuedCount,
        pendingApprovals,
        reminders,
        shipped: done,
      },
    };
  }

  const kind = DRAFT_KINDS[tool];
  const { topic, notes } = draftInput(input);
  const ctx = draftContext(db);
  const { absOut, body } = buildDraft({ kind, topic, notes, ctx, pathInput: input.path, allowedDir });
  fs.mkdirSync(path.dirname(absOut), { recursive: true });
  fs.writeFileSync(absOut, body, 'utf8');
  const rel = path.relative(allowedDir, absOut);
  return {
    status: 'ok',
    result: `${rel} · ${body.length} chars · DRAFT (not sent)`,
    data: { path: rel, kind, chars: body.length },
  };
}

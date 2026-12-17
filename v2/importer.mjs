// Tyler Tower v2 — Task Importer (Markdown, JSON, CSV, Plain Text)
// Never invents or AI-generates tasks. Splits mega-tasks (> ~2h) into agent-sized chunks.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_MAX_CHUNK_MINUTES,
  DEFAULT_YEAR_END_DEADLINE,
  loadV2Config,
} from './config.mjs';
import { appendLog, importItchProblems, nowIso, withTransaction } from './db.mjs';
import { sortQueueTasks } from './queue.mjs';

const VALID_DIVISIONS = new Set(['emails', 'sales', 'marketing', 'ops', 'fin', 'delivery']);

const DIVISION_ALIASES = {
  email: 'emails',
  emails: 'emails',
  inbox: 'emails',
  sale: 'sales',
  sales: 'sales',
  crm: 'sales',
  mkt: 'marketing',
  marketing: 'marketing',
  content: 'marketing',
  social: 'marketing',
  op: 'ops',
  ops: 'ops',
  operations: 'ops',
  eng: 'ops',
  engineering: 'ops',
  tech: 'ops',
  itch: 'ops',
  fin: 'fin',
  finance: 'fin',
  accounting: 'fin',
  deliv: 'delivery',
  delivery: 'delivery',
  client: 'delivery',
  project: 'delivery',
};

const DIVISION_KEYWORDS = [
  ['fin', /\b(invoice|invoicing|xero|stripe|payables|tax|gst|reconcil|budget|accounting|billing)\b/i],
  ['emails', /\b(email|inbox|gmail|reply|newsletter|vendor thread|contractor thread)\b/i],
  ['sales', /\b(lead|prospect|outreach|proposal|deal|pipeline|follow[- ]?up|crm|cold call)\b/i],
  ['marketing', /\b(reel|instagram|meta ad|campaign|graphic|canva|video|thumbnail|post|seo|blog|research)\b/i],
  ['delivery', /\b(client|onboard|qa|quality assurance|deliverable|report|asset|milestone|project plan)\b/i],
  ['ops', /\b(bug|fix|itch|script|server|deploy|legal|compliance|dashboard|infra|sqlite|tauri|tailscale|adapter)\b/i],
];

const DEPT_DEFAULT_LEAD = {
  emails: 'elead',
  sales: 'lexi',
  marketing: 'mlead',
  ops: 'olead',
  fin: 'alead',
  delivery: 'dlead',
};

const AGENT_ROUTING_RULES = {
  emails: [
    ['cmail', /\b(client|reply|thank[- ]you|propos|invitation|follow[- ]?up|restobar|tabrez|safa)\b/i],
    ['imail', /\b(inbox|gmail|unsubscribe|mail|held[- ]back|trash|internal|tracker)\b/i],
  ],
  sales: [
    ['pros', /\b(cold|outreach|prospect|pitch|sponsor|company|companies|15-company|10 cold|whatsapp)\b/i],
    ['piper', /\b(proposal|pricing|offer|quote|package|scope|price|tier)\b/i],
    ['folo', /\b(follow[- ]?up|status|message|check[- ]?in|quiet|stalled|reply)\b/i],
    ['enzo', /\b(enrich|csv|143-row|leads|list|database)\b/i],
    ['ilm', /\b(inbound|referral|signup|apply|application|job|role|cv|resume)\b/i],
  ],
  marketing: [
    ['vid', /\b(reel|video|shoot|film|clip|youtube|timelapse|shorts)\b/i],
    ['gfx', /\b(design|carousel|poster|avatar|banner|graphic|thumbnail|canva)\b/i],
    ['newt', /\b(newsletter|quora|reddit|post|write|article|linkedin|script|story|caption|explain)\b/i],
    ['riley', /\b(research|audit|teardown|benchmark|analytics|review|views|note which)\b/i],
    ['iggy', /\b(instagram|5 pages|bio|bios|@ubada|@1k1|@travel|cta)\b/i],
  ],
  ops: [
    ['dash', /\b(dashboard|tracker|commit graph|quest|metrics|count|score|grafana)\b/i],
    ['report', /\b(summary|doc|spec|readme|prd|one-pager|paragraph|document|write down)\b/i],
    ['scout', /\b(agi|asi|ai\/ml|deep research|repo|19 repos|teardown|competitor|differentiation|benchmark)\b/i],
  ],
  fin: [
    ['invo', /\b(invoice|payment|ca\b|udyam|emi|loan|debt|money|budget|gold|rental|reconcil|owed|payout|foreclosure|propelld|credit)\b/i],
  ],
  delivery: [
    ['qa', /\b(test|qa|verify|audit|check live|lighthouse|bug|end to end|link|dead|confirm)\b/i],
    ['pco', /\b(checklist|roadmap|plan|timeline|status|milestone|volunteer|event|calendar|slot|venue|itinerary)\b/i],
    ['crep', /\b(report|presentation|certificate|write-up|portfolio|deck)\b/i],
  ],
};

export function pickActiveAgent(division, text, activeByDivision, activeSet) {
  const rules = AGENT_ROUTING_RULES[division] || [];
  for (const [agentId, pattern] of rules) {
    if (activeSet.has(agentId) && pattern.test(text)) {
      return agentId;
    }
  }
  const lead = DEPT_DEFAULT_LEAD[division];
  if (lead && activeSet.has(lead)) return lead;
  const pool = activeByDivision.get(division) || [];
  if (pool.length) return pool[0];
  return [...activeSet][0] || 'olead';
}

export function estimateMicroTaskMinutes(title, mainTitle = '') {
  const s = `${title}`.toLowerCase();
  if (/^(find|pick|confirm|check|log|count|rotate|revoke|empty|close|decide|choose|ask|message|send|post|reply|note|circle|mark|tell|paste|open|track|save|skip|reserve)\b/.test(s)) {
    return 15;
  }
  if (/\b(15m|quick|one|1 |checklist|headline|bio|status|reminder|update|clean|remove|fix the typo)\b/.test(s)) {
    return 25;
  }
  if (/^(list|review|audit|plan|outline|group|schedule|tag|reconcile|settle|align|compare|tally|collect|locate|organize)\b/.test(s)) {
    return 30;
  }
  if (/^(write|draft|prepare|record|edit|film|design|tailor|practice|solve|redo|do|run|test|verify|migrate)\b/.test(s)) {
    return 45;
  }
  if (/^(build|implement|deploy|connect|finish|set up|create|automate|integrate|package|document|upload|refactor)\b/.test(s)) {
    return 75;
  }
  if (/subtask|spec|mvp|backend|pipeline/i.test(`${title} ${mainTitle}`)) {
    return 60;
  }
  return 30;
}

export function normalizeDivision(raw, fallbackText = '', defaultDivision = 'ops') {
  if (raw) {
    const key = String(raw).trim().toLowerCase();
    if (VALID_DIVISIONS.has(key)) return key;
    if (DIVISION_ALIASES[key]) return DIVISION_ALIASES[key];
  }
  for (const [div, pattern] of DIVISION_KEYWORDS) {
    if (pattern.test(fallbackText)) return div;
  }
  return VALID_DIVISIONS.has(defaultDivision) ? defaultDivision : 'ops';
}

export function normalizePriority(raw, fallback = 50) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.max(1, Math.min(100, Math.round(raw)));
  }
  const s = String(raw).trim().toLowerCase();
  if (/^\d+$/.test(s)) return Math.max(1, Math.min(100, Number(s)));
  if (s === 'p0' || s === 'critical' || s === 'urgent') return 98;
  if (s === 'p1' || s === 'high') return 85;
  if (s === 'p2' || s === 'medium' || s === 'normal') return 55;
  if (s === 'p3' || s === 'low') return 25;
  return fallback;
}

export function parseDurationMinutes(raw, fallback = 30) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.round(raw);
  }
  if (!raw) return fallback;
  const s = String(raw).trim().toLowerCase();
  if (/^\d+(\.\d+)?$/.test(s)) return Math.max(1, Math.round(Number(s)));
  let total = 0;
  const hMatch = s.match(/(\d+(?:\.\d+)?)\s*(?:h|hr|hrs|hour|hours)\b/);
  const mMatch = s.match(/(\d+(?:\.\d+)?)\s*(?:m|min|mins|minute|minutes)\b/);
  if (hMatch) total += Number(hMatch[1]) * 60;
  if (mMatch) total += Number(mMatch[1]);
  return total > 0 ? Math.round(total) : fallback;
}

export function normalizeDeadline(raw, sourceList = '') {
  if (raw) {
    const s = String(raw).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return `${s}T23:59:59+05:30`;
    const parsed = Date.parse(s);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  if (/2026|main/i.test(sourceList)) {
    return DEFAULT_YEAR_END_DEADLINE;
  }
  return null;
}

function stableHash(input) {
  return crypto.createHash('sha1').update(String(input)).digest('hex').slice(0, 12);
}

function inferSourceList(filePath, explicitSource) {
  if (explicitSource) return explicitSource;
  const base = path.basename(filePath, path.extname(filePath)).toLowerCase();
  if (/2026.*main|main.*2026|mains/i.test(base)) return '2026-mains';
  if (/itch/i.test(base)) return 'itch-problems';
  return base || 'backlog';
}

function extractInlineMetadata(rawLine, context = {}) {
  let text = String(rawLine || '').trim();
  const meta = {
    division: context.division || null,
    assigned_agent: null,
    estimated_minutes: null,
    priority: null,
    deadline: null,
    source_list: context.source_list || null,
    task_type: null,
  };

  const tagPatterns = [
    [/\[div(?:ision)?:\s*([^\]]+)\]/gi, (v) => { meta.division = v.trim(); }],
    [/\[agent:\s*([^\]]+)\]/gi, (v) => { meta.assigned_agent = v.trim().toLowerCase(); }],
    [/\[est:\s*([^\]]+)\]/gi, (v) => { meta.estimated_minutes = parseDurationMinutes(v, null); }],
    [/\[due:\s*([^\]]+)\]/gi, (v) => { meta.deadline = v.trim(); }],
    [/\[p(?:riority)?:\s*([^\]]+)\]/gi, (v) => { meta.priority = normalizePriority(v, null); }],
    [/\[list:\s*([^\]]+)\]/gi, (v) => { meta.source_list = v.trim(); }],
    [/\[source:\s*([^\]]+)\]/gi, (v) => { meta.source_list = v.trim(); }],
    [/\[type:\s*([^\]]+)\]/gi, (v) => { meta.task_type = v.trim().toLowerCase(); }],
  ];

  for (const [re, setter] of tagPatterns) {
    text = text.replace(re, (_, val) => {
      setter(val);
      return ' ';
    });
  }

  // Also support trailing/inline shorthand like (~3h), (90m), due:2026-12-28, P1
  text = text.replace(/\(\s*~?\s*(\d+(?:\.\d+)?\s*(?:h|hr|hrs|hours?|m|min|mins|minutes?))\s*\)/gi, (_, dur) => {
    if (!meta.estimated_minutes) meta.estimated_minutes = parseDurationMinutes(dur, null);
    return ' ';
  });
  text = text.replace(/\bdue:(\d{4}-\d{2}-\d{2})\b/gi, (_, d) => {
    if (!meta.deadline) meta.deadline = d;
    return ' ';
  });
  text = text.replace(/\b(P[0-3])\b/g, (_, p) => {
    if (!meta.priority) meta.priority = normalizePriority(p, null);
    return ' ';
  });
  text = text.replace(/(?:^|\s)#(emails|sales|marketing|ops|fin|finance|delivery)\b/gi, (_, d) => {
    if (!meta.division) meta.division = d;
    return ' ';
  });
  text = text.replace(/(?:^|\s)@([a-z0-9_-]{2,20})\b/gi, (_, a) => {
    if (!meta.assigned_agent) meta.assigned_agent = a.toLowerCase();
    return ' ';
  });

  return {
    title: text.replace(/\s+/g, ' ').trim(),
    meta,
  };
}

function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

export function parseTaskFile(filePath, options = {}) {
  const resolved = path.resolve(filePath);
  const raw = fs.readFileSync(resolved, 'utf8');
  const ext = path.extname(resolved).toLowerCase();
  const defaultSource = inferSourceList(resolved, options.sourceList);
  const items = [];

  if (ext === '.json') {
    const parsed = JSON.parse(raw);
    const arr = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed.tasks)
        ? parsed.tasks
        : Array.isArray(parsed.items)
          ? parsed.items
          : Array.isArray(parsed.backlog)
            ? parsed.backlog
            : [];

    arr.forEach((entry, idx) => {
      if (typeof entry === 'string') {
        const { title, meta } = extractInlineMetadata(entry, { source_list: defaultSource });
        if (!title) return;
        items.push({
          ...meta,
          title,
          source_list: meta.source_list || defaultSource,
          source_ref: `${resolved}#${idx + 1}`,
        });
        return;
      }
      if (!entry || typeof entry !== 'object') return;
      if (entry.done === true || entry.state === 'done' || entry.completed === true) return;
      const title = String(entry.title || entry.name || entry.task || '').trim();
      if (!title) return;
      items.push({
        id: entry.id || null,
        title,
        description: String(entry.description || entry.notes || ''),
        source_list: entry.source_list || entry.sourceList || defaultSource,
        source_ref: entry.source_ref || `${resolved}#${entry.id || idx + 1}`,
        division: entry.division || entry.dept || null,
        assigned_agent: entry.assigned_agent || entry.agent || null,
        priority: entry.priority,
        estimated_minutes: parseDurationMinutes(entry.estimated_minutes ?? entry.minutes ?? entry.estimate, null),
        deadline: entry.deadline || entry.due || null,
        task_type: entry.task_type || entry.type || null,
        subtasks: Array.isArray(entry.subtasks) ? entry.subtasks : null,
      });
    });
    return items;
  }

  if (ext === '.csv') {
    const lines = raw.split(/\r?\n/).filter((l) => l.trim());
    if (!lines.length) return items;
    const headers = parseCsvLine(lines[0]).map((h) => h.toLowerCase().replace(/\s+/g, '_'));
    for (let i = 1; i < lines.length; i++) {
      const cols = parseCsvLine(lines[i]);
      const row = {};
      headers.forEach((h, idx) => { row[h] = cols[idx] ?? ''; });
      if (/^(done|true|completed|x)$/i.test(row.state || row.done || '')) continue;
      const title = (row.title || row.task || row.name || '').trim();
      if (!title) continue;
      items.push({
        id: row.id || null,
        title,
        description: row.description || row.notes || '',
        source_list: row.source_list || defaultSource,
        source_ref: `${resolved}#L${i + 1}`,
        division: row.division || row.dept || null,
        assigned_agent: row.assigned_agent || row.agent || null,
        priority: row.priority,
        estimated_minutes: parseDurationMinutes(row.estimated_minutes || row.minutes || row.estimate, null),
        deadline: row.deadline || row.due || null,
        task_type: row.task_type || row.type || null,
      });
    }
    return items;
  }

  // Markdown (.md) or plain text (.txt)
  const lines = raw.split(/\r?\n/);
  let currentHeadingDiv = null;
  let inCompletedSection = false;

  lines.forEach((line, idx) => {
    const heading = line.match(/^#{1,6}\s+(.+)$/);
    if (heading) {
      const hText = heading[1].trim();
      inCompletedSection = /\b(completed|done|archived)\b/i.test(hText);
      const lower = hText.toLowerCase();
      currentHeadingDiv = VALID_DIVISIONS.has(lower) || DIVISION_ALIASES[lower] ? lower : null;
      return;
    }
    if (inCompletedSection) return;

    const trimmed = line.trim();
    if (!trimmed || /^<!--/.test(trimmed)) return;

    // Skip checked markdown items: - [x] or * [x]
    if (/^(?:[-*+]|\d+\.)\s+\[[xX]\]\s+/.test(trimmed)) return;

    let rawTask = null;
    const checkboxMatch = trimmed.match(/^(?:[-*+]|\d+\.)\s+\[\s\]\s+(.+)$/);
    if (checkboxMatch) {
      rawTask = checkboxMatch[1];
    } else if (ext === '.md') {
      const bulletMatch = trimmed.match(/^(?:[-*+]|\d+\.)\s+(.+)$/);
      if (bulletMatch) rawTask = bulletMatch[1];
    } else if (!trimmed.startsWith('#') && !trimmed.startsWith('//')) {
      rawTask = trimmed.replace(/^(?:[-*+]|\d+\.)\s+/, '');
    }

    if (!rawTask) return;
    const { title, meta } = extractInlineMetadata(rawTask, {
      division: currentHeadingDiv,
      source_list: defaultSource,
    });
    if (!title) return;

    items.push({
      ...meta,
      title,
      source_list: meta.source_list || defaultSource,
      source_ref: `${resolved}#L${idx + 1}`,
    });
  });

  return items;
}

export function chunkTaskItem(item, {
  maxChunkMinutes = DEFAULT_MAX_CHUNK_MINUTES,
  defaultDivision = 'ops',
  validAgentIds = null,
} = {}) {
  const division = normalizeDivision(item.division, `${item.title} ${item.description || ''}`, defaultDivision);
  const priority = normalizePriority(item.priority, /2026|main/i.test(item.source_list) ? 75 : 50);
  const deadline = normalizeDeadline(item.deadline, item.source_list);
  const est = parseDurationMinutes(item.estimated_minutes, 30);

  let assignedAgent = item.assigned_agent ? String(item.assigned_agent).trim().toLowerCase() : null;
  if (validAgentIds && assignedAgent && !validAgentIds.has(assignedAgent)) {
    assignedAgent = null;
  }
  if (!assignedAgent) {
    assignedAgent = DEPT_DEFAULT_LEAD[division] || 'olead';
  }

  const baseId = item.id
    ? String(item.id).trim()
    : `tsk_${stableHash(`${item.source_list}:${item.source_ref || item.title}`)}`;

  const baseRecord = {
    id: baseId,
    title: item.title,
    description: item.description || '',
    source_list: item.source_list || 'backlog',
    source_ref: item.source_ref || baseId,
    division,
    assigned_agent: assignedAgent,
    priority,
    estimated_minutes: est,
    task_type: item.task_type || 'general',
    deadline,
  };

  // Case 1: explicit subtasks provided
  if (Array.isArray(item.subtasks) && item.subtasks.length > 0) {
    const chunks = [];
    let partNum = 0;
    for (const sub of item.subtasks) {
      const subTitle = typeof sub === 'string' ? sub : String(sub.title || '').trim();
      if (!subTitle) continue;
      const subEst = parseDurationMinutes(typeof sub === 'object' ? (sub.estimated_minutes ?? sub.estimate) : null, 45);
      if (subEst > maxChunkMinutes) {
        const splitCount = Math.ceil(subEst / maxChunkMinutes);
        const perChunk = Math.ceil(subEst / splitCount);
        for (let k = 0; k < splitCount; k++) {
          partNum++;
          chunks.push({
            ...baseRecord,
            id: `${baseId}_c${partNum}`,
            title: `${item.title} — ${subTitle} (Part ${k + 1}/${splitCount})`,
            chunk_parent: baseId,
            estimated_minutes: Math.min(maxChunkMinutes, k === splitCount - 1 ? subEst - perChunk * (splitCount - 1) : perChunk),
            source_ref: `${baseRecord.source_ref}#c${partNum}`,
          });
        }
      } else {
        partNum++;
        chunks.push({
          ...baseRecord,
          id: `${baseId}_c${partNum}`,
          title: `${item.title} — ${subTitle}`,
          chunk_parent: baseId,
          estimated_minutes: subEst,
          source_ref: `${baseRecord.source_ref}#c${partNum}`,
        });
      }
    }
    if (chunks.length > 0) {
      return {
        parent: { ...baseRecord, state: 'split' },
        chunks: chunks.map((c, idx) => ({ ...c, chunk_index: idx + 1, chunk_total: chunks.length, state: 'queued' })),
      };
    }
  }

  // Case 2: mega-task exceeds maxChunkMinutes -> split into <= maxChunkMinutes chunks
  if (est > maxChunkMinutes) {
    const count = Math.ceil(est / maxChunkMinutes);
    const baseMin = Math.floor(est / count);
    const rem = est % count;
    const chunks = [];
    for (let i = 0; i < count; i++) {
      const mins = baseMin + (i < rem ? 1 : 0);
      chunks.push({
        ...baseRecord,
        id: `${baseId}_c${i + 1}`,
        title: `${item.title} (Part ${i + 1}/${count})`,
        chunk_parent: baseId,
        chunk_index: i + 1,
        chunk_total: count,
        estimated_minutes: mins,
        state: 'queued',
        source_ref: `${baseRecord.source_ref}#c${i + 1}`,
      });
    }
    return {
      parent: { ...baseRecord, state: 'split' },
      chunks,
    };
  }

  // Case 3: already agent-sized (<= maxChunkMinutes)
  return {
    parent: null,
    chunks: [{ ...baseRecord, chunk_parent: null, chunk_index: null, chunk_total: null, state: 'queued' }],
  };
}

export function importTasks(db, rawItems, {
  dryRun = false,
  cfg = loadV2Config(),
  actor = 'importer',
  now = new Date(),
} = {}) {
  const validAgentIds = new Set(
    db.prepare('SELECT id FROM agents WHERE is_active = 1').all().map((r) => r.id)
  );
  const existingIds = new Set(
    db.prepare('SELECT id FROM tasks').all().map((r) => r.id)
  );
  const existingRefs = new Set(
    db.prepare('SELECT source_ref FROM tasks WHERE source_ref IS NOT NULL').all().map((r) => r.source_ref)
  );

  const ts = nowIso(now);
  const plannedParents = [];
  const plannedChunks = [];
  const skippedExisting = [];

  for (const item of rawItems) {
    const { parent, chunks } = chunkTaskItem(item, {
      maxChunkMinutes: cfg.maxChunkMinutes,
      validAgentIds,
    });

    const targetId = parent ? parent.id : chunks[0].id;
    const targetRef = parent ? parent.source_ref : chunks[0].source_ref;
    if (existingIds.has(targetId) || (targetRef && existingRefs.has(targetRef))) {
      skippedExisting.push({ id: targetId, title: item.title, source_list: item.source_list });
      continue;
    }

    existingIds.add(targetId);
    if (targetRef) existingRefs.add(targetRef);

    if (parent) {
      plannedParents.push({ ...parent, created_at: ts });
    }
    for (const c of chunks) {
      existingIds.add(c.id);
      if (c.source_ref) existingRefs.add(c.source_ref);
      plannedChunks.push({ ...c, created_at: ts });
    }
  }

  const previewQueue = sortQueueTasks(plannedChunks, {
    now,
    quickWinMinutes: cfg.quickWinMinutes,
    deadlineBufferHours: cfg.deadlineBufferHours,
  });

  if (!dryRun && (plannedParents.length || plannedChunks.length)) {
    const insertStmt = db.prepare(`
      INSERT INTO tasks (
        id, title, description, source_list, source_ref,
        chunk_parent, chunk_index, chunk_total, division, assigned_agent,
        state, priority, estimated_minutes, task_type, deadline, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    withTransaction(db, () => {
      for (const p of plannedParents) {
        insertStmt.run(
          p.id, p.title, p.description, p.source_list, p.source_ref,
          null, null, null, p.division, p.assigned_agent,
          'split', p.priority, p.estimated_minutes, p.task_type, p.deadline, p.created_at
        );
        appendLog(db, {
          entityType: 'task',
          entityId: p.id,
          event: 'task_split',
          fromState: null,
          toState: 'split',
          actor,
          detail: {
            title: p.title,
            source_list: p.source_list,
            estimated_minutes: p.estimated_minutes,
          },
          ts,
        });
      }

      for (const c of plannedChunks) {
        insertStmt.run(
          c.id, c.title, c.description, c.source_list, c.source_ref,
          c.chunk_parent, c.chunk_index, c.chunk_total, c.division, c.assigned_agent,
          'queued', c.priority, c.estimated_minutes, c.task_type, c.deadline, c.created_at
        );
        appendLog(db, {
          entityType: 'task',
          entityId: c.id,
          event: 'task_imported',
          fromState: null,
          toState: 'queued',
          actor,
          detail: {
            title: c.title,
            source_list: c.source_list,
            chunk_parent: c.chunk_parent,
            division: c.division,
            assigned_agent: c.assigned_agent,
            estimated_minutes: c.estimated_minutes,
            deadline: c.deadline,
          },
          ts,
        });
      }
    });
  }

  return {
    dryRun,
    rawCount: rawItems.length,
    splitMegaTasks: plannedParents.length,
    importedLeafTasks: plannedChunks.length,
    skippedExisting: skippedExisting.length,
    previewQueue,
  };
}

export function importTylerMains(db, mainsDoc, {
  dryRun = false,
  cfg = loadV2Config(),
  actor = 'importer',
  now = new Date(),
  sourceList = '2026-mains',
} = {}) {
  const activeAgents = db.prepare('SELECT id, division FROM agents WHERE is_active = 1').all();
  const activeSet = new Set(activeAgents.map((a) => a.id));
  const activeByDivision = new Map();
  for (const a of activeAgents) {
    if (!activeByDivision.has(a.division)) activeByDivision.set(a.division, []);
    activeByDivision.get(a.division).push(a.id);
  }

  const existingIds = new Set(db.prepare('SELECT id FROM tasks').all().map((r) => r.id));
  const mains = Array.isArray(mainsDoc?.mains) ? mainsDoc.mains : [];
  const ts = nowIso(now);

  const plannedMains = [];
  const plannedSubtasks = [];
  const plannedMicros = [];
  let skippedExisting = 0;
  let totalMains = 0;
  let totalSubtasks = 0;
  let totalMicros = 0;

  for (const main of mains) {
    totalMains++;
    const mainId = `main-${main.id}`;
    const mainDeadline = normalizeDeadline(main.deadline, sourceList);
    const mainPriority = Math.max(
      40,
      Math.min(98, 100 - (Number(main.rank) || 25) + (Number(main.repeatedBy) || 1) * 2)
    );
    const mainDivision = normalizeDivision(null, `${main.title} ${main.note || ''}`, 'ops');
    const mainAgent = pickActiveAgent(mainDivision, `${main.title} ${main.note || ''}`, activeByDivision, activeSet);

    const subtasks = Array.isArray(main.subtasks) ? main.subtasks : [];
    const mainMeta = {
      level: 'main',
      rank: main.rank,
      sources: main.sources || [],
      repeatedBy: main.repeatedBy || 1,
      note: main.note || '',
    };

    let mainTotalMins = 0;
    const subRecordsForMain = [];

    subtasks.forEach((sub, sIdx) => {
      totalSubtasks++;
      const subId = `sub-${main.id}-${sIdx + 1}`;
      const micros = Array.isArray(sub.microTasks) ? sub.microTasks : [];
      const subContext = `${main.title} ${sub.name} ${main.note || ''}`;
      const subDivision = normalizeDivision(null, subContext, mainDivision);
      const subAgent = pickActiveAgent(subDivision, subContext, activeByDivision, activeSet);
      let subTotalMins = 0;

      micros.forEach((micro, mIdx) => {
        totalMicros++;
        const microId = String(micro.id);
        const fullText = `${micro.title} ${sub.name} ${main.title}`;
        const division = normalizeDivision(null, fullText, subDivision);
        const assignedAgent = pickActiveAgent(division, fullText, activeByDivision, activeSet);
        const estMins = estimateMicroTaskMinutes(micro.title, main.title);
        subTotalMins += estMins;

        if (!existingIds.has(microId)) {
          existingIds.add(microId);
          plannedMicros.push({
            id: microId,
            title: micro.title,
            description: `[#${main.rank} ${main.title} › ${sub.name}] ${main.note || ''}`.trim(),
            source_list: sourceList,
            source_ref: `tyler-tasks-import.json#${microId}`,
            chunk_parent: subId,
            chunk_index: mIdx + 1,
            chunk_total: micros.length,
            division,
            assigned_agent: assignedAgent,
            state: micro.done ? 'done' : 'queued',
            priority: mainPriority,
            estimated_minutes: estMins,
            task_type: 'general',
            deadline: mainDeadline,
            created_at: ts,
            metadata: JSON.stringify({
              level: 'micro',
              main_id: mainId,
              main_rank: main.rank,
              main_title: main.title,
              subtask_id: subId,
              subtask_name: sub.name,
              repeatedBy: main.repeatedBy || 1,
              sources: main.sources || [],
            }),
          });
        } else {
          skippedExisting++;
        }
      });

      mainTotalMins += subTotalMins;
      if (!existingIds.has(subId)) {
        existingIds.add(subId);
        subRecordsForMain.push({
          id: subId,
          title: `${main.title} — ${sub.name}`,
          description: main.note || '',
          source_list: sourceList,
          source_ref: `tyler-tasks-import.json#${subId}`,
          chunk_parent: mainId,
          chunk_index: sIdx + 1,
          chunk_total: subtasks.length,
          division: subDivision,
          assigned_agent: subAgent,
          state: 'split',
          priority: mainPriority,
          estimated_minutes: Math.max(15, subTotalMins),
          task_type: 'general',
          deadline: mainDeadline,
          created_at: ts,
          metadata: JSON.stringify({
            level: 'subtask',
            main_id: mainId,
            main_rank: main.rank,
            subtask_name: sub.name,
            microTaskCount: micros.length,
          }),
        });
      }
    });

    if (!existingIds.has(mainId)) {
      existingIds.add(mainId);
      plannedMains.push({
        id: mainId,
        title: main.title,
        description: main.note || '',
        source_list: sourceList,
        source_ref: `tyler-tasks-import.json#main-${main.rank}`,
        chunk_parent: null,
        chunk_index: main.rank,
        chunk_total: mains.length,
        division: mainDivision,
        assigned_agent: mainAgent,
        state: 'split',
        priority: mainPriority,
        estimated_minutes: Math.max(30, mainTotalMins),
        task_type: 'general',
        deadline: mainDeadline,
        created_at: ts,
        metadata: JSON.stringify(mainMeta),
      });
    }
    plannedSubtasks.push(...subRecordsForMain);
  }

  const previewQueue = sortQueueTasks(plannedMicros, {
    now,
    quickWinMinutes: cfg.quickWinMinutes,
    deadlineBufferHours: cfg.deadlineBufferHours,
  });

  if (!dryRun && (plannedMains.length || plannedSubtasks.length || plannedMicros.length)) {
    const insertStmt = db.prepare(`
      INSERT INTO tasks (
        id, title, description, source_list, source_ref,
        chunk_parent, chunk_index, chunk_total, division, assigned_agent,
        state, priority, estimated_minutes, task_type, deadline, created_at, metadata
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    withTransaction(db, () => {
      for (const row of [...plannedMains, ...plannedSubtasks, ...plannedMicros]) {
        insertStmt.run(
          row.id, row.title, row.description, row.source_list, row.source_ref,
          row.chunk_parent, row.chunk_index, row.chunk_total, row.division, row.assigned_agent,
          row.state, row.priority, row.estimated_minutes, row.task_type, row.deadline, row.created_at, row.metadata
        );
      }
      appendLog(db, {
        entityType: 'importer',
        entityId: sourceList,
        event: 'tyler_mains_imported',
        actor,
        detail: {
          mains: plannedMains.length,
          subtasks: plannedSubtasks.length,
          microTasks: plannedMicros.length,
          skippedExisting,
        },
        ts,
      });
    });
  }

  return {
    dryRun,
    format: 'tyler-mains',
    mainsCount: totalMains,
    subtasksCount: totalSubtasks,
    microTasksCount: totalMicros,
    rawCount: totalMains,
    splitMegaTasks: plannedMains.length + plannedSubtasks.length,
    importedLeafTasks: plannedMicros.length,
    skippedExisting,
    previewQueue,
  };
}

export function importFromFiles(db, filePaths, options = {}) {
  const genericItems = [];
  const specialResults = [];
  let itchResult = null;

  for (const fp of filePaths) {
    const resolved = path.resolve(fp);
    if (path.extname(resolved).toLowerCase() === '.json') {
      const parsed = JSON.parse(fs.readFileSync(resolved, 'utf8'));
      if (parsed && Array.isArray(parsed.mains)) {
        specialResults.push(importTylerMains(db, parsed, options));
        continue;
      }
      if (parsed && Array.isArray(parsed.problems)) {
        itchResult = importItchProblems(db, parsed, options);
        continue;
      }
    }
    genericItems.push(...parseTaskFile(fp, options));
  }

  const genericResult = genericItems.length
    ? importTasks(db, genericItems, options)
    : {
        dryRun: !!options.dryRun,
        rawCount: 0,
        splitMegaTasks: 0,
        importedLeafTasks: 0,
        skippedExisting: 0,
        previewQueue: [],
      };

  const allMains = specialResults.reduce((s, r) => s + r.mainsCount, 0);
  const allSubs = specialResults.reduce((s, r) => s + r.subtasksCount, 0);
  const allMicros = specialResults.reduce((s, r) => s + r.microTasksCount, 0);

  return {
    dryRun: !!options.dryRun,
    mainsCount: allMains,
    subtasksCount: allSubs,
    microTasksCount: allMicros,
    rawCount: genericResult.rawCount + allMains,
    splitMegaTasks: genericResult.splitMegaTasks + specialResults.reduce((s, r) => s + r.splitMegaTasks, 0),
    importedLeafTasks: genericResult.importedLeafTasks + specialResults.reduce((s, r) => s + r.importedLeafTasks, 0),
    skippedExisting: genericResult.skippedExisting + specialResults.reduce((s, r) => s + r.skippedExisting, 0),
    itch: itchResult,
    previewQueue: [
      ...specialResults.flatMap((r) => r.previewQueue),
      ...genericResult.previewQueue,
    ],
  };
}

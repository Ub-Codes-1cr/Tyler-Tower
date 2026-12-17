// Tyler Tower v2 — Queue Inspector CLI
// Usage:
//   node v2/queue-cli.mjs [--limit 30] [--division ops] [--source 2026-mains] [--now 2026-12-29T09:00:00+05:30] [--json]
import { loadV2Config } from './config.mjs';
import { openDatabase } from './db.mjs';
import { getOrderedQueue, getQueueStats } from './queue.mjs';

function parseArgs(argv) {
  const opts = {
    limit: 30,
    division: null,
    sourceList: null,
    dbPath: null,
    now: new Date(),
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--limit' && argv[i + 1]) opts.limit = Number(argv[++i]) || 30;
    else if (a === '--division' && argv[i + 1]) opts.division = argv[++i];
    else if (a === '--source' && argv[i + 1]) opts.sourceList = argv[++i];
    else if (a === '--db' && argv[i + 1]) opts.dbPath = argv[++i];
    else if (a === '--now' && argv[i + 1]) opts.now = new Date(argv[++i]);
  }
  return opts;
}

const args = parseArgs(process.argv.slice(2));
const cfg = loadV2Config(args.dbPath ? { dbPath: args.dbPath } : {});
const { db, dbPath } = openDatabase({ cfg });

try {
  const stats = getQueueStats(db, {
    now: args.now,
    challengeTarget: cfg.challengeTarget,
    quickWinMinutes: cfg.quickWinMinutes,
    deadlineBufferHours: cfg.deadlineBufferHours,
  });
  const queue = getOrderedQueue(db, {
    division: args.division,
    sourceList: args.sourceList,
    limit: args.limit,
    now: args.now,
    quickWinMinutes: cfg.quickWinMinutes,
    deadlineBufferHours: cfg.deadlineBufferHours,
  });

  if (args.json) {
    console.log(JSON.stringify({ dbPath, stats, queue }, null, 2));
  } else {
    console.log(`=== Tyler Tower v2 Queue ===`);
    console.log(`DB: ${dbPath}`);
    console.log(`${stats.progressLabel} | Active leaf tasks: ${stats.totalLeafTasks} (${stats.splitParentCount} split containers) | Est. work: ${stats.totalEstimatedHours}h`);
    console.log(
      `Hierarchy: ${stats.hierarchy.mains} mains · ${stats.hierarchy.subtasks} subtasks · ${stats.hierarchy.microTasks} micro-tasks | Roster: ${stats.roster.active} active / ${stats.roster.benched} benched (editable in settings)`
    );
    console.log(
      `Itch slots: ${stats.itch.total} total (${stats.itch.populated} populated, ${stats.itch.emptySlots} empty slots)`
    );
    console.log(
      `Tiers: CRITICAL_DEADLINE=${stats.tierCounts.CRITICAL_DEADLINE} | QUICK_WIN=${stats.tierCounts.QUICK_WIN} | DEADLINE_SCHEDULED=${stats.tierCounts.DEADLINE_SCHEDULED} | BACKLOG=${stats.tierCounts.BACKLOG}`
    );
    if (stats.byDivision.length) {
      console.log('By division: ' + stats.byDivision.map((d) => `${d.division}=${d.total}`).join(' · '));
    }
    if (queue.length) {
      console.log(`\nShowing top ${queue.length}:`);
      for (const t of queue) {
        const dueTag = t.deadline ? ` due:${t.deadline.slice(0, 10)}` : '';
        console.log(
          `  #${t.queue_rank} [${t.queue_tier}] ${t.estimated_minutes}m | ${t.division}/${t.assigned_agent} | ${t.source_list}${dueTag} — ${t.title}`
        );
      }
    } else {
      console.log('\nQueue is empty. Import your real task lists via: node v2/import-cli.mjs --input <file> --dry-run');
    }
  }
} finally {
  db.close();
}

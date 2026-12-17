// Tyler Tower v2 — Importer CLI
// Usage:
//   node v2/import-cli.mjs --input list1.md list2.json --dry-run
//   node v2/import-cli.mjs --input 2026-mains.md --source 2026-mains
import { loadV2Config } from './config.mjs';
import { openDatabase } from './db.mjs';
import { importFromFiles } from './importer.mjs';

function parseArgs(argv) {
  const opts = {
    inputs: [],
    dryRun: false,
    sourceList: undefined,
    division: undefined,
    dbPath: undefined,
    json: false,
    limit: 25,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--json') opts.json = true;
    else if ((a === '--input' || a === '-i') && argv[i + 1]) {
      while (argv[i + 1] && !argv[i + 1].startsWith('-')) {
        opts.inputs.push(argv[++i]);
      }
    } else if (a === '--source' && argv[i + 1]) opts.sourceList = argv[++i];
    else if (a === '--division' && argv[i + 1]) opts.division = argv[++i];
    else if (a === '--db' && argv[i + 1]) opts.dbPath = argv[++i];
    else if (a === '--limit' && argv[i + 1]) opts.limit = Number(argv[++i]) || 25;
    else if (!a.startsWith('-')) opts.inputs.push(a);
  }
  return opts;
}

const args = parseArgs(process.argv.slice(2));
if (!args.inputs.length) {
  console.error('Usage: node v2/import-cli.mjs --input <file1> [file2 ...] [--dry-run] [--source <list>] [--division <dept>] [--db <path>]');
  process.exit(1);
}

const cfg = loadV2Config(args.dbPath ? { dbPath: args.dbPath } : {});
const { db, dbPath } = openDatabase({ cfg });

try {
  const result = importFromFiles(db, args.inputs, {
    dryRun: args.dryRun,
    cfg,
    sourceList: args.sourceList,
    defaultDivision: args.division,
  });

  if (args.json) {
    console.log(JSON.stringify({ dbPath, ...result }, null, 2));
  } else {
    console.log(`=== Tyler Tower v2 Importer (${args.dryRun ? 'DRY-RUN — no DB writes' : 'COMMITTED'}) ===`);
    console.log(`DB: ${dbPath}`);
    console.log(`Files: ${args.inputs.join(', ')}`);
    if (result.mainsCount) {
      console.log(
        `Mains hierarchy: ${result.mainsCount} mains · ${result.subtasksCount} subtasks · ${result.microTasksCount} micro-tasks`
      );
    }
    if (result.itch) {
      console.log(
        `Itch problems: ${result.itch.totalSlots} slots (${result.itch.populated} populated, ${result.itch.emptySlots} empty slots)`
      );
    }
    console.log(
      `Raw items: ${result.rawCount} | Split containers: ${result.splitMegaTasks} | Leaf tasks: ${result.importedLeafTasks} | Skipped existing: ${result.skippedExisting}`
    );
    if (result.previewQueue.length) {
      console.log(`\nTop ${Math.min(args.limit, result.previewQueue.length)} in queue order (quick wins first, deadline-guarded):`);
      for (const t of result.previewQueue.slice(0, args.limit)) {
        const chunkTag = t.chunk_parent ? ` [chunk ${t.chunk_index}/${t.chunk_total}]` : '';
        const dueTag = t.deadline ? ` due:${t.deadline.slice(0, 10)}` : '';
        console.log(
          `  #${t.queue_rank} [${t.queue_tier}] ${t.estimated_minutes}m | ${t.division}/${t.assigned_agent} | ${t.source_list}${dueTag}${chunkTag} — ${t.title}`
        );
      }
    }
  }
} finally {
  db.close();
}

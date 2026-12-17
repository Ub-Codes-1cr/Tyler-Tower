// Tyler Tower v2 — Active Roster Settings CLI
// Usage:
//   node v2/roster-cli.mjs                     # Show active (25) & benched (10) seats
//   node v2/roster-cli.mjs --enable ada        # Move seat to active in settings
//   node v2/roster-cli.mjs --disable vid       # Move seat to benched in settings
//   node v2/roster-cli.mjs --set id1,id2,...   # Replace active list in settings
import { loadV2Config } from './config.mjs';
import { getActiveRoster, openDatabase, setActiveRoster } from './db.mjs';

const argv = process.argv.slice(2);
const cfg = loadV2Config();
const { db } = openDatabase({ cfg });

try {
  let roster = getActiveRoster(db);
  const enableIdx = argv.indexOf('--enable');
  const disableIdx = argv.indexOf('--disable');
  const setIdx = argv.indexOf('--set');

  if (setIdx >= 0 && argv[setIdx + 1]) {
    const ids = argv[setIdx + 1].split(',').map((s) => s.trim()).filter(Boolean);
    roster = setActiveRoster(db, ids, 'cli-settings');
  } else if (enableIdx >= 0 && argv[enableIdx + 1]) {
    const add = argv[enableIdx + 1].split(',').map((s) => s.trim()).filter(Boolean);
    roster = setActiveRoster(db, [...new Set([...roster.activeIds, ...add])], 'cli-settings');
  } else if (disableIdx >= 0 && argv[disableIdx + 1]) {
    const drop = new Set(argv[disableIdx + 1].split(',').map((s) => s.trim()).filter(Boolean));
    roster = setActiveRoster(db, roster.activeIds.filter((id) => !drop.has(id)), 'cli-settings');
  }

  console.log(`=== Tyler Tower v2 Roster Settings ===`);
  console.log(`Active (${roster.activeIds.length}): ${roster.activeIds.join(', ')}`);
  console.log(`Benched (${roster.benchedIds.length}): ${roster.benchedIds.join(', ')}`);
  if (roster.externalAgents.length) {
    console.log(`External agents: ${roster.externalAgents.join(', ')}`);
  }
} finally {
  db.close();
}

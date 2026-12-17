// Tyler Tower v2 — Chat Adapter CLI
// Usage:
//   node v2/adapter-cli.mjs status
//   node v2/adapter-cli.mjs config instinct --url <web-ui-url> [--enable] [--headless false]
//   node v2/adapter-cli.mjs login instinct [--url <web-ui-url>]
//   node v2/adapter-cli.mjs run-one [--dry-run] [--task <id>]
import path from 'node:path';
import readline from 'node:readline';
import { loadV2Config } from './config.mjs';
import { appendLog, getSetting, nowIso, openDatabase, setSetting } from './db.mjs';
import { getOrderedQueue, getQueueStats, peekNextTask } from './queue.mjs';
import { BrowserSessionManager } from './adapters/browser-session.mjs';
import { AdapterCore } from './adapters/core.mjs';
import { getInstinctConfig } from './adapters/plugins/instinct.mjs';
import { loadDefaultPlugins } from './adapters/registry.mjs';

const argv = process.argv.slice(2);
const cmd = argv[0] || 'status';

function getFlag(name, fallback = null) {
  const idx = argv.indexOf(name);
  if (idx < 0) return fallback;
  return argv[idx + 1] && !argv[idx + 1].startsWith('--') ? argv[idx + 1] : true;
}

const cfg = loadV2Config();
const { db } = openDatabase({ cfg });
const browserManager = new BrowserSessionManager({
  profilesDir: path.join(cfg.dataDir, 'browser-profiles'),
});
const core = new AdapterCore({
  db,
  cfg,
  plugins: loadDefaultPlugins(),
  browserManager,
});

try {
  if (cmd === 'status') {
    const conns = core.listConnections();
    const icfg = getInstinctConfig(db, cfg);
    console.log('=== Tyler Tower v2 Chat Connections ===');
    for (const c of conns) {
      const pluginLoaded = core.getPlugin(c.adapter_plugin) ? 'plugin:ready' : 'plugin:pending-phase5';
      const extra = c.id === 'instinct'
        ? ` · url=${icfg.url} · chat="${icfg.chatName}" · wait=${Math.round(icfg.initialWaitMs / 1000)}s`
        : '';
      console.log(
        `  #${c.onboarding_order} ${c.id.padEnd(10)} | enabled=${c.enabled} | health=${c.health.padEnd(12)} | quota=${c.quota_state.padEnd(12)} | today=${c.daily_usage} | ${pluginLoaded}${extra}`
      );
    }
  } else if (cmd === 'config') {
    const target = argv[1] || 'instinct';
    if (target !== 'instinct') {
      throw new Error(`Phase 2 supports configuring "instinct" first (got "${target}").`);
    }
    const existing = getSetting(db, 'instinct_config', {});
    const url = getFlag('--url', existing.url || 'https://web.whatsapp.com');
    const chatName = getFlag('--chat', existing.chatName || 'Instinct');
    const headlessFlag = getFlag('--headless', null);
    const waitMs = getFlag('--wait-ms', null);
    const progressMs = getFlag('--progress-ms', null);
    const inputSelector = getFlag('--input-selector', existing.inputSelector || null);
    const sendSelector = getFlag('--send-selector', existing.sendSelector || null);
    const messageSelector = getFlag('--message-selector', existing.messageSelector || null);
    const enable = argv.includes('--enable');

    const nextCfg = {
      ...existing,
      ...(url ? { url: String(url) } : {}),
      ...(chatName && chatName !== true ? { chatName: String(chatName) } : {}),
      ...(headlessFlag !== null ? { headless: headlessFlag !== 'false' && headlessFlag !== '0' } : {}),
      ...(waitMs !== null && Number.isFinite(Number(waitMs)) ? { initialWaitMs: Number(waitMs) } : {}),
      ...(progressMs !== null && Number.isFinite(Number(progressMs)) ? { progressCheckIntervalMs: Number(progressMs) } : {}),
      ...(inputSelector ? { inputSelector: String(inputSelector) } : {}),
      ...(sendSelector ? { sendSelector: String(sendSelector) } : {}),
      ...(messageSelector ? { incomingSelector: String(messageSelector) } : {}),
    };
    setSetting(db, 'instinct_config', nextCfg, 'adapter-cli');

    if (enable) {
      db.prepare(`
        UPDATE chat_connections
        SET enabled = 1,
            health = CASE WHEN ? != '' THEN 'healthy' ELSE 'unconfigured' END,
            last_checked_at = ?
        WHERE id = 'instinct'
      `).run(nextCfg.url || 'https://web.whatsapp.com', nowIso());
      appendLog(db, {
        entityType: 'chat',
        entityId: 'instinct',
        event: 'chat_enabled',
        actor: 'adapter-cli',
        detail: { url: nextCfg.url, chatName: nextCfg.chatName },
      });
    }
    console.log('Saved instinct_config:', JSON.stringify(nextCfg));
  } else if (cmd === 'login') {
    const target = argv[1] || 'instinct';
    const icfg = getInstinctConfig(db, cfg);
    const url = getFlag('--url', icfg.url || 'https://web.whatsapp.com');
    const chatName = getFlag('--chat', icfg.chatName || 'Instinct');
    console.log(`Opening persistent Chrome profile for "${target}" at ${url}`);
    console.log(`Profile dir: ${browserManager.profilePath(target)}`);
    const page = await browserManager.getPage(target, { headless: false });
    await page.goto(String(url), { waitUntil: 'domcontentloaded' });

    console.log(`Waiting up to 180s for WhatsApp Web login (#pane-side visible)... Scan the QR code in the Chrome window.`);
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const enterPromise = new Promise((resolve) => rl.once('line', () => resolve('enter')));
    const chatListPromise = page
      .locator(icfg.chatListSelector)
      .first()
      .waitFor({ state: 'visible', timeout: 180000 })
      .then(() => 'chat_list_visible');

    const winner = await Promise.race([enterPromise, chatListPromise]);
    rl.close();
    console.log(`Login detected via: ${winner}`);

    // Give WhatsApp Web a moment to finish syncing session IndexedDB before closing
    await page.waitForTimeout(2500);

    setSetting(db, 'instinct_config', {
      ...getSetting(db, 'instinct_config', {}),
      url: String(url),
      chatName: String(chatName),
    }, 'adapter-cli');
    db.prepare(`UPDATE chat_connections SET enabled = 1, health = 'healthy', last_checked_at = ? WHERE id = ?`)
      .run(nowIso(), target);
    console.log(`Saved WhatsApp Web session & enabled "${target}" (chat="${chatName}").`);
  } else if (cmd === 'run-one') {
    const dryRun = argv.includes('--dry-run');
    const taskId = getFlag('--task', null);
    const task = taskId && taskId !== true
      ? db.prepare('SELECT * FROM tasks WHERE id = ?').get(String(taskId))
      : peekNextTask(db);

    if (!task) {
      console.log('No queued task found.');
    } else {
      const res = await core.executeTask(task, { dryRun });
      const stats = getQueueStats(db);
      console.log(JSON.stringify({ result: res, progress: stats.progressLabel }, null, 2));
    }
  } else {
    console.error('Unknown command. Use: status | config instinct --url <url> [--enable] | login instinct | run-one [--dry-run] [--task <id>]');
    process.exitCode = 1;
  }
} finally {
  await browserManager.closeAll();
  db.close();
}

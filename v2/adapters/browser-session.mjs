// Tyler Tower v2 — Persistent Playwright Browser Session Manager
// Used ONLY for chat services that have no official API (e.g. web UI chats).
// Stores login/session cookies locally in data/browser-profiles/<pluginId>/ so auth never leaves the Legion.
import fs from 'node:fs';
import path from 'node:path';

async function getChromium() {
  try {
    const pw = await import('playwright');
    return pw.chromium;
  } catch {
    const pw = await import('playwright-core');
    return pw.chromium;
  }
}

export class BrowserSessionManager {
  constructor({ profilesDir, logger = console }) {
    this.profilesDir = path.resolve(profilesDir);
    this.logger = logger;
    this.contexts = new Map();
  }

  profilePath(pluginId) {
    return path.join(this.profilesDir, pluginId);
  }

  async openContext(pluginId, { headless = true, channel = 'chrome' } = {}) {
    const existing = this.contexts.get(pluginId);
    if (existing) {
      if (existing.headless === headless) return existing.context;
      await this.closeContext(pluginId);
    }

    const chromium = await getChromium();
    const userDataDir = this.profilePath(pluginId);
    fs.mkdirSync(userDataDir, { recursive: true });

    const launchOpts = {
      headless,
      viewport: { width: 1366, height: 860 },
      args: ['--disable-blink-features=AutomationControlled'],
    };

    let context;
    try {
      context = await chromium.launchPersistentContext(userDataDir, {
        ...launchOpts,
        channel,
      });
    } catch {
      context = await chromium.launchPersistentContext(userDataDir, launchOpts);
    }

    this.contexts.set(pluginId, { context, headless });
    return context;
  }

  async getPage(pluginId, opts = {}) {
    const context = await this.openContext(pluginId, opts);
    const pages = context.pages();
    return pages.length ? pages[0] : await context.newPage();
  }

  async closeContext(pluginId) {
    const entry = this.contexts.get(pluginId);
    if (!entry) return;
    this.contexts.delete(pluginId);
    try {
      await entry.context.close();
    } catch {}
  }

  async closeAll() {
    for (const id of [...this.contexts.keys()]) {
      await this.closeContext(id);
    }
  }
}

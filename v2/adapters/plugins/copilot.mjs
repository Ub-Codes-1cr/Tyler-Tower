// Tyler Tower v2 — Microsoft Copilot Web UI Plugin (Playwright browser automation — no consumer API)
import { getSetting } from '../../db.mjs';
import { AdapterError } from '../core.mjs';

export const copilotPlugin = {
  id: 'copilot',
  service: 'Microsoft Copilot',
  mode: 'browser',
  strengths: ['general', 'writing', 'emails'],

  async healthCheck({ db }) {
    const cfg = db ? getSetting(db, 'copilot_config', {}) : {};
    return {
      ok: true,
      health: cfg.url ? 'healthy' : 'unconfigured',
      url: cfg.url || 'https://copilot.microsoft.com',
    };
  },

  async sendPrompt({ prompt, db, browserManager }) {
    if (!browserManager) {
      throw new AdapterError('BrowserSessionManager required for Copilot web UI', { code: 'UNCONFIGURED' });
    }
    const ccfg = db ? getSetting(db, 'copilot_config', {}) : {};
    const url = ccfg.url || 'https://copilot.microsoft.com';
    const timeoutMs = Number(ccfg.timeoutMs || 120000);
    const inputSel = ccfg.inputSelector || 'textarea, [contenteditable="true"]';
    const msgSel = ccfg.messageSelector || '[data-content="ai-message"], .ai-message, [data-role="assistant"]';

    const page = await browserManager.getPage('copilot', { headless: ccfg.headless ?? true });
    if (!page.url().startsWith(url)) {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    }

    const input = page.locator(inputSel).first();
    await input.waitFor({ state: 'visible', timeout: 30000 });
    const initialCount = await page.locator(msgSel).count().catch(() => 0);

    await input.click();
    await input.fill(prompt);
    await input.press('Enter');

    const start = Date.now();
    let last = '';
    let changedAt = Date.now();
    while (Date.now() - start < timeoutMs) {
      const count = await page.locator(msgSel).count().catch(() => 0);
      if (count > initialCount) {
        const txt = (await page.locator(msgSel).nth(count - 1).innerText().catch(() => '')).trim();
        if (txt !== last) {
          last = txt;
          changedAt = Date.now();
        }
        if (last.length > 0 && Date.now() - changedAt >= 1500) {
          return { reply: last, tokensIn: Math.ceil(prompt.length / 4), tokensOut: Math.ceil(last.length / 4), costUsd: 0 };
        }
      }
      await page.waitForTimeout(300);
    }
    throw new AdapterError('Timed out waiting for Copilot reply', { code: 'TIMEOUT', retriable: true });
  },
};

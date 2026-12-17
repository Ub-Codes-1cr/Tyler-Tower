// Tyler Tower v2 — OpenClaw Adapter Plugin (shared core + browser session fallback)
import { getSetting } from '../../db.mjs';
import { AdapterError } from '../core.mjs';

export const openclawPlugin = {
  id: 'openclaw',
  service: 'OpenClaw',
  mode: 'browser',
  strengths: ['automation', 'ops', 'browser'],

  async healthCheck({ db }) {
    const cfg = db ? getSetting(db, 'openclaw_config', {}) : {};
    const hasKey = Boolean(process.env.OPENCLAW_API_KEY);
    return {
      ok: hasKey || Boolean(cfg.url),
      health: hasKey || cfg.url ? 'healthy' : 'unconfigured',
      mode: hasKey ? 'api' : 'browser',
    };
  },

  async sendPrompt({ db, browserManager }) {
    const cfg = db ? getSetting(db, 'openclaw_config', {}) : {};
    if (!process.env.OPENCLAW_API_KEY && !cfg.url && !browserManager) {
      throw new AdapterError('OpenClaw is NOT CONNECTED (set OPENCLAW_API_KEY or configure browser session)', { code: 'UNCONFIGURED' });
    }
    throw new AdapterError('OpenClaw live execution requires configured endpoint or active browser session', { code: 'UNCONFIGURED' });
  },
};

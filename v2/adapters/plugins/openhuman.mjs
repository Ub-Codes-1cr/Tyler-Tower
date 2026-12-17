// Tyler Tower v2 — OpenHuman Adapter Plugin (shared core + browser session fallback)
import { getSetting } from '../../db.mjs';
import { AdapterError } from '../core.mjs';

export const openhumanPlugin = {
  id: 'openhuman',
  service: 'OpenHuman',
  mode: 'browser',
  strengths: ['emails', 'sales', 'support'],

  async healthCheck({ db }) {
    const cfg = db ? getSetting(db, 'openhuman_config', {}) : {};
    const hasKey = Boolean(process.env.OPENHUMAN_API_KEY);
    return {
      ok: hasKey || Boolean(cfg.url),
      health: hasKey || cfg.url ? 'healthy' : 'unconfigured',
      mode: hasKey ? 'api' : 'browser',
    };
  },

  async sendPrompt({ db, browserManager }) {
    const cfg = db ? getSetting(db, 'openhuman_config', {}) : {};
    if (!process.env.OPENHUMAN_API_KEY && !cfg.url && !browserManager) {
      throw new AdapterError('OpenHuman is NOT CONNECTED (set OPENHUMAN_API_KEY or configure browser session)', { code: 'UNCONFIGURED' });
    }
    throw new AdapterError('OpenHuman live execution requires configured endpoint or active browser session', { code: 'UNCONFIGURED' });
  },
};

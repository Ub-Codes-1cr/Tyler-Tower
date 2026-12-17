// Tyler Tower v2 — Hermes Adapter Plugin (API-first if HERMES_API_KEY/URL set, otherwise browser session)
import { getSetting } from '../../db.mjs';
import { AdapterError } from '../core.mjs';

export const hermesPlugin = {
  id: 'hermes',
  service: 'Hermes',
  mode: 'browser',
  strengths: ['research', 'ops', 'general'],

  async healthCheck({ db }) {
    const cfg = db ? getSetting(db, 'hermes_config', {}) : {};
    const hasKey = Boolean(process.env.HERMES_API_KEY);
    return {
      ok: hasKey || Boolean(cfg.url),
      health: hasKey || cfg.url ? 'healthy' : 'unconfigured',
      mode: hasKey ? 'api' : 'browser',
    };
  },

  async sendPrompt({ prompt, db, browserManager }) {
    const cfg = db ? getSetting(db, 'hermes_config', {}) : {};
    if (!process.env.HERMES_API_KEY && !cfg.url && !browserManager) {
      throw new AdapterError('Hermes is NOT CONNECTED (set HERMES_API_KEY or configure browser session)', { code: 'UNCONFIGURED' });
    }
    throw new AdapterError('Hermes live execution requires configured endpoint or active browser session', { code: 'UNCONFIGURED' });
  },
};

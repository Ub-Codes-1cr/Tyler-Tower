// Tyler Tower v2 — Paperclip Adapter Plugin (shared core + browser session fallback)
import { getSetting } from '../../db.mjs';
import { AdapterError } from '../core.mjs';

export const paperclipPlugin = {
  id: 'paperclip',
  service: 'Paperclip',
  mode: 'browser',
  strengths: ['ops', 'delivery', 'tasks'],

  async healthCheck({ db }) {
    const cfg = db ? getSetting(db, 'paperclip_config', {}) : {};
    const hasKey = Boolean(process.env.PAPERCLIP_API_KEY);
    return {
      ok: hasKey || Boolean(cfg.url),
      health: hasKey || cfg.url ? 'healthy' : 'unconfigured',
      mode: hasKey ? 'api' : 'browser',
    };
  },

  async sendPrompt({ db, browserManager }) {
    const cfg = db ? getSetting(db, 'paperclip_config', {}) : {};
    if (!process.env.PAPERCLIP_API_KEY && !cfg.url && !browserManager) {
      throw new AdapterError('Paperclip is NOT CONNECTED (set PAPERCLIP_API_KEY or configure browser session)', { code: 'UNCONFIGURED' });
    }
    throw new AdapterError('Paperclip live execution requires configured endpoint or active browser session', { code: 'UNCONFIGURED' });
  },
};

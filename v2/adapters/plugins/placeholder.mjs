// Tyler Tower v2 — Placeholder Tenant Adapter Plugin Factory (seats 15–25 until named/configured)
import { AdapterError } from '../core.mjs';

export function makePlaceholderPlugin(order) {
  const id = `placeholder-${order}`;
  return {
    id,
    service: `PLACEHOLDER Tenant #${order}`,
    mode: 'placeholder',
    strengths: [],

    async healthCheck() {
      return { ok: false, health: 'unconfigured', placeholder: true };
    },

    async sendPrompt() {
      throw new AdapterError(`PLACEHOLDER Tenant #${order} has no product or credentials configured yet`, { code: 'UNCONFIGURED' });
    },
  };
}

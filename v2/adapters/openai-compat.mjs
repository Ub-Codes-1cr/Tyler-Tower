// Tyler Tower v2 — Shared Official OpenAI-Compatible REST Helper
import { AdapterError } from './core.mjs';

export function makeOpenAICompatPlugin({
  id,
  service,
  endpoint,
  envKey,
  defaultModel,
  strengths = ['general'],
}) {
  return {
    id,
    service,
    mode: 'api',
    strengths,

    async healthCheck() {
      const key = process.env[envKey];
      return key
        ? { ok: true, health: 'healthy', endpoint, model: defaultModel }
        : { ok: false, health: 'unconfigured', reason: `Missing ${envKey}` };
    },

    async sendPrompt({ prompt }) {
      const apiKey = process.env[envKey];
      if (!apiKey) {
        throw new AdapterError(`${service} requires ${envKey}`, { code: 'UNCONFIGURED' });
      }
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: process.env[`${id.toUpperCase()}_MODEL`] || defaultModel,
          messages: [{ role: 'user', content: prompt }],
        }),
      });

      if (res.status === 429) {
        const retryAfterSec = Number(res.headers.get('retry-after')) || 900;
        throw new AdapterError(`${service} rate limited (HTTP 429)`, {
          code: 'RATE_LIMITED',
          retryAfterMs: retryAfterSec * 1000,
        });
      }
      if (res.status === 401 || res.status === 403) {
        throw new AdapterError(`${service} auth failed (HTTP ${res.status})`, {
          code: 'AUTH_REQUIRED',
        });
      }
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new AdapterError(`${service} HTTP ${res.status}: ${body.slice(0, 200)}`, {
          code: 'NETWORK',
          retriable: res.status >= 500,
        });
      }

      const data = await res.json();
      const reply = data?.choices?.[0]?.message?.content || '';
      return {
        reply,
        tokensIn: data?.usage?.prompt_tokens || 0,
        tokensOut: data?.usage?.completion_tokens || 0,
        costUsd: 0,
      };
    },
  };
}

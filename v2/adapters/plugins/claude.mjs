// Tyler Tower v2 — Official Anthropic Claude Messages API Plugin
import { AdapterError } from '../core.mjs';

export const claudePlugin = {
  id: 'claude',
  service: 'Anthropic Claude',
  mode: 'api',
  strengths: ['coding', 'writing', 'ops', 'analysis'],

  async healthCheck() {
    const key = process.env.ANTHROPIC_API_KEY;
    return key
      ? { ok: true, health: 'healthy', model: process.env.CLAUDE_MODEL || 'claude-sonnet-4-5' }
      : { ok: false, health: 'unconfigured', reason: 'Missing ANTHROPIC_API_KEY' };
  },

  async sendPrompt({ prompt }) {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) {
      throw new AdapterError('Anthropic Claude requires ANTHROPIC_API_KEY', { code: 'UNCONFIGURED' });
    }
    const model = process.env.CLAUDE_MODEL || 'claude-sonnet-4-5';
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model,
        max_tokens: 2048,
        messages: [{ role: 'user', content: prompt }],
      }),
    });

    if (res.status === 429 || res.status === 529) {
      const retryAfterSec = Number(res.headers.get('retry-after')) || 900;
      throw new AdapterError(`Claude rate limited (HTTP ${res.status})`, {
        code: 'RATE_LIMITED',
        retryAfterMs: retryAfterSec * 1000,
      });
    }
    if (res.status === 401 || res.status === 403) {
      throw new AdapterError(`Claude auth failed (HTTP ${res.status})`, { code: 'AUTH_REQUIRED' });
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new AdapterError(`Claude HTTP ${res.status}: ${body.slice(0, 200)}`, {
        code: 'NETWORK',
        retriable: res.status >= 500,
      });
    }

    const data = await res.json();
    const reply = (data?.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
    return {
      reply,
      tokensIn: data?.usage?.input_tokens || 0,
      tokensOut: data?.usage?.output_tokens || 0,
      costUsd: 0,
    };
  },
};

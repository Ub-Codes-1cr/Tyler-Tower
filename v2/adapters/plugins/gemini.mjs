// Tyler Tower v2 — Official Google Gemini API Plugin (Ranked #1 in fallback order)
import { AdapterError } from '../core.mjs';

export const geminiPlugin = {
  id: 'gemini',
  service: 'Google Gemini',
  mode: 'api',
  strengths: ['general', 'research', 'coding', 'planning', 'multimodal', 'writing'],

  async healthCheck() {
    const key = process.env.GEMINI_API_KEY;
    return key
      ? { ok: true, health: 'healthy', model: process.env.GEMINI_MODEL || 'gemini-2.5-flash' }
      : { ok: false, health: 'unconfigured', reason: 'Missing GEMINI_API_KEY' };
  },

  async sendPrompt({ prompt }) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      throw new AdapterError('Google Gemini requires GEMINI_API_KEY', { code: 'UNCONFIGURED' });
    }
    const model = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
      }),
    });

    if (res.status === 429) {
      const retryAfterSec = Number(res.headers.get('retry-after')) || 900;
      throw new AdapterError('Gemini rate limited (HTTP 429)', {
        code: 'RATE_LIMITED',
        retryAfterMs: retryAfterSec * 1000,
      });
    }
    if (res.status === 401 || res.status === 403) {
      throw new AdapterError(`Gemini auth failed (HTTP ${res.status})`, { code: 'AUTH_REQUIRED' });
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new AdapterError(`Gemini HTTP ${res.status}: ${body.slice(0, 200)}`, {
        code: 'NETWORK',
        retriable: res.status >= 500,
      });
    }

    const data = await res.json();
    const parts = data?.candidates?.[0]?.content?.parts || [];
    const reply = parts.map((p) => p.text || '').join('\n').trim();
    const usage = data?.usageMetadata || {};
    return {
      reply,
      tokensIn: usage.promptTokenCount || 0,
      tokensOut: usage.candidatesTokenCount || 0,
      costUsd: 0,
    };
  },
};

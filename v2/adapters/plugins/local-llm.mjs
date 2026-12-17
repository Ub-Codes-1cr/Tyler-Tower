// Tyler Tower v2 — Local Model Plugin (Ollama / OpenAI-compatible local runtime)
// Last-resort local fallback (never sends task data outside the Legion).
import { AdapterError } from '../core.mjs';

export const localLlmPlugin = {
  id: 'local-llm',
  service: 'Local Model (Ollama/LM Studio)',
  mode: 'api',
  strengths: ['general', 'coding', 'ops', 'offline'],

  async healthCheck() {
    const host = (process.env.OLLAMA_HOST || 'http://127.0.0.1:11434').replace(/\/$/, '');
    try {
      const res = await fetch(`${host}/api/tags`, { signal: AbortSignal.timeout(2500) });
      return res.ok
        ? { ok: true, health: 'healthy', host }
        : { ok: false, health: 'down', reason: `HTTP ${res.status}` };
    } catch (err) {
      return { ok: false, health: 'down', reason: err.message };
    }
  },

  async sendPrompt({ prompt }) {
    const host = (process.env.OLLAMA_HOST || 'http://127.0.0.1:11434').replace(/\/$/, '');
    const model = process.env.LOCAL_LLM_MODEL || 'qwen2.5:7b';
    let res;
    try {
      res = await fetch(`${host}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model,
          stream: false,
          messages: [{ role: 'user', content: prompt }],
        }),
      });
    } catch (err) {
      throw new AdapterError(`Local LLM unreachable at ${host}: ${err.message}`, {
        code: 'DOWN',
        retriable: true,
      });
    }

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new AdapterError(`Local LLM HTTP ${res.status}: ${body.slice(0, 200)}`, {
        code: 'NETWORK',
        retriable: res.status >= 500,
      });
    }
    const data = await res.json();
    const reply = data?.message?.content || data?.response || '';
    return {
      reply,
      tokensIn: data?.prompt_eval_count || 0,
      tokensOut: data?.eval_count || 0,
      costUsd: 0,
    };
  },
};

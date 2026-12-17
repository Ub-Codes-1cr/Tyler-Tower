// Tyler Tower v2 — Adapter Plugin Registry (All 25 External AI Tenant Plugins)
import { claudePlugin } from './plugins/claude.mjs';
import { copilotPlugin } from './plugins/copilot.mjs';
import { deepseekPlugin } from './plugins/deepseek.mjs';
import { geminiPlugin } from './plugins/gemini.mjs';
import { grokPlugin } from './plugins/grok.mjs';
import { hermesPlugin } from './plugins/hermes.mjs';
import { instinctPlugin } from './plugins/instinct.mjs';
import { localLlmPlugin } from './plugins/local-llm.mjs';
import { mistralPlugin } from './plugins/mistral.mjs';
import { openaiPlugin } from './plugins/openai.mjs';
import { openclawPlugin } from './plugins/openclaw.mjs';
import { openhumanPlugin } from './plugins/openhuman.mjs';
import { paperclipPlugin } from './plugins/paperclip.mjs';
import { perplexityPlugin } from './plugins/perplexity.mjs';
import { makePlaceholderPlugin } from './plugins/placeholder.mjs';

export function loadDefaultPlugins() {
  const placeholders = Array.from({ length: 11 }, (_, i) => makePlaceholderPlugin(i + 15));
  return [
    instinctPlugin,
    geminiPlugin,
    claudePlugin,
    openaiPlugin,
    grokPlugin,
    perplexityPlugin,
    deepseekPlugin,
    mistralPlugin,
    copilotPlugin,
    localLlmPlugin,
    hermesPlugin,
    openclawPlugin,
    paperclipPlugin,
    openhumanPlugin,
    ...placeholders,
  ];
}

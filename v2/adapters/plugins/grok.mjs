import { makeOpenAICompatPlugin } from '../openai-compat.mjs';

export const grokPlugin = makeOpenAICompatPlugin({
  id: 'grok',
  service: 'xAI Grok',
  endpoint: 'https://api.x.ai/v1/chat/completions',
  envKey: 'XAI_API_KEY',
  defaultModel: 'grok-3-mini',
  strengths: ['social', 'research', 'marketing', 'general'],
});

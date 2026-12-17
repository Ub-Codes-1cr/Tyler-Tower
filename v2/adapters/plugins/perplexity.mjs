import { makeOpenAICompatPlugin } from '../openai-compat.mjs';

export const perplexityPlugin = makeOpenAICompatPlugin({
  id: 'perplexity',
  service: 'Perplexity',
  endpoint: 'https://api.perplexity.ai/chat/completions',
  envKey: 'PERPLEXITY_API_KEY',
  defaultModel: 'sonar',
  strengths: ['research', 'web', 'facts', 'sales'],
});

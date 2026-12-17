import { makeOpenAICompatPlugin } from '../openai-compat.mjs';

export const mistralPlugin = makeOpenAICompatPlugin({
  id: 'mistral',
  service: 'Mistral Le Chat',
  endpoint: 'https://api.mistral.ai/v1/chat/completions',
  envKey: 'MISTRAL_API_KEY',
  defaultModel: 'mistral-small-latest',
  strengths: ['general', 'writing', 'emails'],
});

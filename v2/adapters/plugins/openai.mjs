import { makeOpenAICompatPlugin } from '../openai-compat.mjs';

export const openaiPlugin = makeOpenAICompatPlugin({
  id: 'openai',
  service: 'OpenAI ChatGPT',
  endpoint: 'https://api.openai.com/v1/chat/completions',
  envKey: 'OPENAI_API_KEY',
  defaultModel: 'gpt-4o-mini',
  strengths: ['general', 'coding', 'planning', 'writing'],
});

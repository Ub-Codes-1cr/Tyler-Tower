import { makeOpenAICompatPlugin } from '../openai-compat.mjs';

export const deepseekPlugin = makeOpenAICompatPlugin({
  id: 'deepseek',
  service: 'DeepSeek',
  endpoint: 'https://api.deepseek.com/chat/completions',
  envKey: 'DEEPSEEK_API_KEY',
  defaultModel: 'deepseek-chat',
  strengths: ['coding', 'dsa', 'ops', 'reasoning'],
});

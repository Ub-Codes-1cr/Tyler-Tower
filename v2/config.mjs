// Tyler Tower v2 — Configuration & Safety Gates
// Keeps all v1 config intact while adding v2 local-first daemon, SQLite, and safety settings.
import path from 'node:path';
import { loadConfig as loadV1Config, ROOT } from '../config.mjs';

export { ROOT };

// Single configurable gate list: widening it later (e.g. adding 'outbound_post') is a one-line change.
export const DEFAULT_SAFETY_GATES = [
  'spend_money',
  'permanent_delete',
];

// Ranked model fallback order: Gemini first, local model as fallback (never cheapest-first).
export const DEFAULT_MODEL_FALLBACK_ORDER = [
  'gemini',
  'local-llm',
];

// Provider-grouped model catalog for the Task Panel & All Tasks model picker
export const DEFAULT_MODEL_CATALOG = [
  { provider: 'Anthropic Claude', adapterId: 'claude', models: [{ id: 'sonnet', label: 'Claude Sonnet 4.6' }, { id: 'opus', label: 'Claude Opus 4.6' }, { id: 'haiku', label: 'Claude Haiku 4.5' }] },
  { provider: 'Google Gemini', adapterId: 'gemini', models: [{ id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' }, { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' }] },
  { provider: 'OpenAI', adapterId: 'openai', models: [{ id: 'gpt-4o', label: 'GPT-4o' }, { id: 'o3-mini', label: 'o3-mini' }] },
  { provider: 'OpenCode', adapterId: 'opencode', models: [{ id: 'opencode-zen', label: 'OpenCode Zen (Free)' }, { id: 'opencode-local', label: 'OpenCode Local' }] },
  { provider: 'Local / Open-Source', adapterId: 'local-llm', models: [{ id: 'ollama/qwen2.5-coder', label: 'Ollama Qwen 2.5 Coder' }, { id: 'ollama/llama3.3', label: 'Ollama Llama 3.3' }] },
  { provider: 'DeepSeek', adapterId: 'deepseek', models: [{ id: 'deepseek-chat', label: 'DeepSeek Chat' }, { id: 'deepseek-reasoner', label: 'DeepSeek Reasoner' }] },
  { provider: 'xAI Grok', adapterId: 'grok', models: [{ id: 'grok-3', label: 'Grok 3' }] },
  { provider: 'Perplexity', adapterId: 'perplexity', models: [{ id: 'sonar-pro', label: 'Sonar Pro' }] },
  { provider: 'Mistral', adapterId: 'mistral', models: [{ id: 'mistral-large', label: 'Mistral Large' }] },
  { provider: 'Microsoft Copilot', adapterId: 'copilot', models: [{ id: 'copilot-web', label: 'Copilot Web Session' }] },
  { provider: 'Hermes', adapterId: 'hermes', models: [{ id: 'hermes-agent', label: 'Hermes Agent' }] },
  { provider: 'OpenClaw', adapterId: 'openclaw', models: [{ id: 'openclaw-agent', label: 'OpenClaw Agent' }] },
  { provider: 'Paperclip', adapterId: 'paperclip', models: [{ id: 'paperclip-agent', label: 'Paperclip Agent' }] },
  { provider: 'OpenHuman', adapterId: 'openhuman', models: [{ id: 'openhuman-agent', label: 'OpenHuman Agent' }] },
  { provider: 'Instinct (Placeholder)', adapterId: 'instinct', models: [{ id: 'instinct-placeholder', label: 'Instinct (Needs Key)' }] },
];

// Onboarding order: Instinct comes first as the front door (placeholder until key); 25 external AI tenants total.
export const DEFAULT_CHAT_SEEDS = [
  { id: 'instinct', service: 'Instinct (Placeholder)', adapterPlugin: 'instinct', authReference: 'ENV:INSTINCT_API_KEY (PLACEHOLDER)', onboardingOrder: 1, enabled: 0 },
  { id: 'gemini', service: 'Google Gemini', adapterPlugin: 'gemini', authReference: 'ENV:GEMINI_API_KEY', onboardingOrder: 2, enabled: 0 },
  { id: 'claude', service: 'Anthropic Claude', adapterPlugin: 'claude', authReference: 'ENV:ANTHROPIC_API_KEY', onboardingOrder: 3, enabled: 0 },
  { id: 'openai', service: 'OpenAI ChatGPT', adapterPlugin: 'openai', authReference: 'ENV:OPENAI_API_KEY', onboardingOrder: 4, enabled: 0 },
  { id: 'grok', service: 'xAI Grok', adapterPlugin: 'grok', authReference: 'ENV:XAI_API_KEY', onboardingOrder: 5, enabled: 0 },
  { id: 'perplexity', service: 'Perplexity', adapterPlugin: 'perplexity', authReference: 'ENV:PERPLEXITY_API_KEY', onboardingOrder: 6, enabled: 0 },
  { id: 'deepseek', service: 'DeepSeek', adapterPlugin: 'deepseek', authReference: 'ENV:DEEPSEEK_API_KEY', onboardingOrder: 7, enabled: 0 },
  { id: 'mistral', service: 'Mistral Le Chat', adapterPlugin: 'mistral', authReference: 'ENV:MISTRAL_API_KEY', onboardingOrder: 8, enabled: 0 },
  { id: 'copilot', service: 'Microsoft Copilot', adapterPlugin: 'copilot', authReference: 'BROWSER:COPILOT', onboardingOrder: 9, enabled: 0 },
  { id: 'local-llm', service: 'Local Model (Ollama/LM Studio)', adapterPlugin: 'local-llm', authReference: 'LOCAL:OLLAMA_HOST', onboardingOrder: 10, enabled: 0 },
  { id: 'hermes', service: 'Hermes', adapterPlugin: 'hermes', authReference: 'ENV:HERMES_API_KEY / BROWSER:HERMES', onboardingOrder: 11, enabled: 0 },
  { id: 'openclaw', service: 'OpenClaw', adapterPlugin: 'openclaw', authReference: 'ENV:OPENCLAW_API_KEY / BROWSER:OPENCLAW', onboardingOrder: 12, enabled: 0 },
  { id: 'paperclip', service: 'Paperclip', adapterPlugin: 'paperclip', authReference: 'ENV:PAPERCLIP_API_KEY / BROWSER:PAPERCLIP', onboardingOrder: 13, enabled: 0 },
  { id: 'openhuman', service: 'OpenHuman', adapterPlugin: 'openhuman', authReference: 'ENV:OPENHUMAN_API_KEY / BROWSER:OPENHUMAN', onboardingOrder: 14, enabled: 0 },
  ...Array.from({ length: 11 }, (_, idx) => {
    const n = idx + 15;
    return {
      id: `placeholder-${n}`,
      service: `PLACEHOLDER Tenant #${n}`,
      adapterPlugin: `placeholder-${n}`,
      authReference: 'PLACEHOLDER:NEEDS_NAME_AND_KEY',
      onboardingOrder: n,
      enabled: 0,
    };
  }),
];

export const DEFAULT_CHALLENGE_TARGET = 500;
export const DEFAULT_MAX_CHUNK_MINUTES = 120; // Agent-sized chunks under ~2 hours each
export const DEFAULT_QUICK_WIN_MINUTES = 45;  // Quick wins run first so the bar moves from day one
export const DEFAULT_DEADLINE_BUFFER_HOURS = 72; // Promote deadline items before slack drops below 72h
export const DEFAULT_YEAR_END_DEADLINE = '2026-12-31T23:59:59+05:30';

export const NIGHT_SHIFT_WINDOW_IST = {
  startHour: 0,
  endHour: 6,
};

export function loadV2Config(overrides = {}) {
  const v1 = loadV1Config();
  const v2Section = v1.v2 || {};

  const dataDir = path.resolve(ROOT, overrides.dataDir || process.env.TYLER_DATA_DIR || v2Section.dataDir || 'data');
  const dbPath = path.resolve(ROOT, overrides.dbPath || process.env.TYLER_DB_PATH || v2Section.dbPath || path.join(dataDir, 'tyler-tower-v2.db'));
  const trashDir = path.resolve(ROOT, overrides.trashDir || process.env.TYLER_TRASH_DIR || v2Section.trashDir || path.join(dataDir, 'trash'));
  const allowedWorkDir = path.resolve(ROOT, overrides.allowedWorkDir || process.env.TYLER_WORK_DIR || v2Section.allowedWorkDir || path.join(ROOT, 'work'));

  const safetyGates = Array.isArray(overrides.safetyGates)
    ? overrides.safetyGates
    : Array.isArray(v2Section.safetyGates)
      ? v2Section.safetyGates
      : [...DEFAULT_SAFETY_GATES];

  const modelFallbackOrder = Array.isArray(overrides.modelFallbackOrder)
    ? overrides.modelFallbackOrder
    : Array.isArray(v2Section.modelFallbackOrder)
      ? v2Section.modelFallbackOrder
      : [...DEFAULT_MODEL_FALLBACK_ORDER];

  return {
    ...v1,
    dataDir,
    dbPath,
    trashDir,
    allowedWorkDir,
    safetyGates,
    modelFallbackOrder,
    challengeTarget: Number(overrides.challengeTarget ?? v2Section.challengeTarget ?? DEFAULT_CHALLENGE_TARGET),
    maxChunkMinutes: Number(overrides.maxChunkMinutes ?? v2Section.maxChunkMinutes ?? DEFAULT_MAX_CHUNK_MINUTES),
    quickWinMinutes: Number(overrides.quickWinMinutes ?? v2Section.quickWinMinutes ?? DEFAULT_QUICK_WIN_MINUTES),
    deadlineBufferHours: Number(overrides.deadlineBufferHours ?? v2Section.deadlineBufferHours ?? DEFAULT_DEADLINE_BUFFER_HOURS),
    tickIntervalMs: Number(overrides.tickIntervalMs ?? process.env.TYLER_TICK_MS ?? v2Section.tickIntervalMs ?? 15000),
  };
}

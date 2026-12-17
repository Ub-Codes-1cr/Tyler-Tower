// Tyler Tower v2 — Phase 8J Google status (prepare-only).
// Gmail inbox/send and Google Calendar stay BLOCKED until the owner reconnects Google.
// This tool only reports whether the env-var credentials exist — it never reads or prints secret values.
export class GoogleToolError extends Error {
  constructor(message, code = 'INVALID_INPUT') {
    super(message);
    this.name = 'GoogleToolError';
    this.code = code;
  }
}

export const GOOGLE_TOOLS = {
  'google.status': { level: 'R', description: 'Google connection state from env vars only (values never read)' },
};

const REQUIRED_ENV = ['TYLER_GOOGLE_CLIENT_ID', 'TYLER_GOOGLE_CLIENT_SECRET', 'TYLER_GOOGLE_REFRESH_TOKEN'];

export function isGoogleTool(tool) {
  return Object.hasOwn(GOOGLE_TOOLS, tool);
}

export function googleToolLevel(tool) {
  return GOOGLE_TOOLS[tool]?.level || null;
}

export function listGoogleTools() {
  return Object.entries(GOOGLE_TOOLS).map(([id, def]) => ({ id, ...def }));
}

export function summarizeGoogleInput(tool) {
  return tool;
}

export function preflightGoogleTool(tool) {
  if (!isGoogleTool(tool)) throw new GoogleToolError(`Unknown Google tool: ${tool}`, 'UNKNOWN_TOOL');
}

export function runGoogleTool({ tool }) {
  if (!isGoogleTool(tool)) throw new GoogleToolError(`Unknown Google tool: ${tool}`, 'UNKNOWN_TOOL');
  const present = Object.fromEntries(REQUIRED_ENV.map((k) => [k, Boolean(process.env[k])]));
  const connected = REQUIRED_ENV.every((k) => present[k]);
  return {
    status: 'ok',
    result: connected
      ? 'Google credentials present (env vars set) — Gmail/Calendar wiring not yet exercised; say the word to wire read-only tools'
      : `Google NOT connected — Gmail inbox/send, Calendar sync remain BLOCKED. Set ${REQUIRED_ENV.join(', ')} as environment variables (secrets stay out of code).`,
    data: { connected, varsPresent: present },
  };
}

-- Tyler Tower v2 — Single-File Local-First SQLite Schema
-- Stored on the Legion only (never synced via Google Drive).

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  division TEXT NOT NULL,
  desk_pod TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT '',
  skills TEXT NOT NULL DEFAULT '[]',           -- JSON array of skill IDs
  current_task_id TEXT,                        -- Current active task ID (nullable)
  lifetime_completed INTEGER NOT NULL DEFAULT 0,
  lifetime_failed INTEGER NOT NULL DEFAULT 0,
  lifetime_minutes REAL NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  source_list TEXT NOT NULL,                   -- e.g. 2026-mains, itch-problems, project-backlog
  source_ref TEXT,                             -- Stable key/path+line for idempotent imports
  chunk_parent TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  chunk_index INTEGER,                         -- 1-based chunk number when split
  chunk_total INTEGER,                         -- Total sibling chunks when split
  division TEXT NOT NULL,                      -- emails, sales, marketing, ops, fin, delivery
  assigned_agent TEXT REFERENCES agents(id) ON DELETE SET NULL,
  state TEXT NOT NULL DEFAULT 'queued' CHECK (
    state IN ('split', 'queued', 'in_progress', 'waiting_approval', 'rate_limited', 'blocked', 'done', 'failed', 'cancelled')
  ),
  priority INTEGER NOT NULL DEFAULT 50,        -- 1..100 (higher = more urgent)
  estimated_minutes INTEGER NOT NULL DEFAULT 30,
  task_type TEXT NOT NULL DEFAULT 'general',   -- Routing hint for chat adapters
  deadline TEXT,                               -- ISO-8601 deadline (e.g. 2026-12-31T23:59:59+05:30)
  scheduled_for TEXT,                          -- Optional target ISO timestamp
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  result_artifact_link TEXT,
  error_message TEXT,
  metadata TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS itch_problems (
  id TEXT PRIMARY KEY,
  category TEXT,
  itch_score REAL,
  problem TEXT,
  note TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open' CHECK (
    status IN ('open', 'empty_slot', 'queued', 'done')
  ),
  task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS chat_connections (
  id TEXT PRIMARY KEY,
  service TEXT NOT NULL,
  adapter_plugin TEXT NOT NULL,
  auth_reference TEXT NOT NULL DEFAULT '',     -- Env var or keychain ref, never raw secret
  quota_state TEXT NOT NULL DEFAULT 'ok' CHECK (
    quota_state IN ('ok', 'rate_limited', 'exhausted', 'down')
  ),
  quota_reset_at TEXT,
  daily_usage INTEGER NOT NULL DEFAULT 0,
  daily_tokens INTEGER NOT NULL DEFAULT 0,
  health TEXT NOT NULL DEFAULT 'unconfigured' CHECK (
    health IN ('healthy', 'degraded', 'down', 'unconfigured')
  ),
  onboarding_order INTEGER NOT NULL DEFAULT 99,
  enabled INTEGER NOT NULL DEFAULT 0,
  last_checked_at TEXT
);

CREATE TABLE IF NOT EXISTS skills (
  id TEXT PRIMARY KEY,
  upstream_path TEXT NOT NULL,
  division_mapping TEXT NOT NULL DEFAULT '[]', -- JSON array of divisions
  agent_mapping TEXT NOT NULL DEFAULT '[]',    -- JSON array of agent IDs
  vetting_state TEXT NOT NULL DEFAULT 'pending' CHECK (
    vetting_state IN ('pending', 'sandbox_passed', 'sandbox_failed')
  ),
  enabled INTEGER NOT NULL DEFAULT 0,          -- Always imported disabled (0) until sandbox vetting passes
  last_vetted_at TEXT,
  notes TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  chat_used TEXT REFERENCES chat_connections(id) ON DELETE SET NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  outcome TEXT NOT NULL DEFAULT 'running' CHECK (
    outcome IN ('running', 'completed', 'rate_limited', 'failed', 'approval_paused')
  ),
  log TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  gate_type TEXT NOT NULL,                     -- Checked against safetyGates config list
  payload_summary TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (
    state IN ('pending', 'approved', 'denied')
  ),
  created_at TEXT NOT NULL,
  decided_at TEXT,
  decision_note TEXT
);

CREATE TABLE IF NOT EXISTS daily_stats (
  stat_date TEXT PRIMARY KEY,                  -- YYYY-MM-DD in IST
  tasks_completed INTEGER NOT NULL DEFAULT 0,
  tasks_failed INTEGER NOT NULL DEFAULT 0,
  tasks_in_flight INTEGER NOT NULL DEFAULT 0,
  per_division_counts TEXT NOT NULL DEFAULT '{}', -- JSON object
  hours_worked REAL NOT NULL DEFAULT 0,
  pushed_to_glance INTEGER NOT NULL DEFAULT 0,
  pushed_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS state_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  event TEXT NOT NULL,
  from_state TEXT,
  to_state TEXT,
  actor TEXT NOT NULL DEFAULT 'system',
  detail TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS action_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  tool TEXT NOT NULL,
  input_summary TEXT NOT NULL,
  approval_level TEXT NOT NULL CHECK (approval_level IN ('R', 'W', 'X')),
  status TEXT NOT NULL,
  result TEXT NOT NULL DEFAULT ''
);

-- Phase 8B: [W]/[X] file-tool calls wait here until the owner decides the linked approval.
CREATE TABLE IF NOT EXISTS pending_tool_calls (
  approval_id TEXT PRIMARY KEY REFERENCES approvals(id) ON DELETE CASCADE,
  tool TEXT NOT NULL,
  approval_level TEXT NOT NULL CHECK (approval_level IN ('W', 'X')),
  input_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (
    status IN ('pending', 'executed', 'failed', 'denied')
  ),
  result TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  executed_at TEXT
);

-- Phase 8K: long-running approved tools (yt.transcript) run as background jobs so approvals
-- return immediately; the owner polls yt.job instead of holding the HTTP request open.
CREATE TABLE IF NOT EXISTS tool_jobs (
  id TEXT PRIMARY KEY,
  approval_id TEXT,
  tool TEXT NOT NULL,
  input_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'error')),
  result TEXT NOT NULL DEFAULT '',
  started_at TEXT NOT NULL,
  finished_at TEXT
);

-- Phase 8F: reminders fired by the local clock.
CREATE TABLE IF NOT EXISTS reminders (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  due_at TEXT NOT NULL,
  repeat TEXT NOT NULL DEFAULT 'once' CHECK (repeat IN ('once', 'daily', 'weekly')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'done', 'cancelled')),
  created_at TEXT NOT NULL,
  fired_at TEXT
);

-- Phase 8F: standing page watches (hash of visible text).
CREATE TABLE IF NOT EXISTS watches (
  id TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'stopped')),
  last_hash TEXT NOT NULL DEFAULT '',
  last_checked_at TEXT,
  last_changed_at TEXT,
  created_at TEXT NOT NULL
);

-- Phase 8I: local errand options (price candidates the owner adds or Tyler fills from browsing).
CREATE TABLE IF NOT EXISTS errand_options (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('shop', 'food', 'flight', 'hotel', 'ride', 'gift')),
  title TEXT NOT NULL,
  price REAL NOT NULL CHECK (price >= 0),
  currency TEXT NOT NULL,
  qty INTEGER NOT NULL DEFAULT 1 CHECK (qty >= 1),
  url TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'candidate' CHECK (status IN ('candidate', 'chosen', 'dropped')),
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tasks_state ON tasks(state);
CREATE INDEX IF NOT EXISTS idx_tasks_division ON tasks(division);
CREATE INDEX IF NOT EXISTS idx_tasks_deadline ON tasks(deadline);
CREATE INDEX IF NOT EXISTS idx_tasks_source_ref ON tasks(source_ref);
CREATE INDEX IF NOT EXISTS idx_tasks_chunk_parent ON tasks(chunk_parent);
CREATE INDEX IF NOT EXISTS idx_runs_task_id ON runs(task_id);
CREATE INDEX IF NOT EXISTS idx_approvals_state ON approvals(state);
CREATE INDEX IF NOT EXISTS idx_state_logs_ts ON state_logs(ts);
CREATE INDEX IF NOT EXISTS idx_state_logs_entity ON state_logs(entity_type, entity_id);

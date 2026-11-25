CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  provider TEXT NOT NULL,
  status TEXT NOT NULL,
  avatar_variant TEXT NOT NULL,
  model_metadata TEXT NOT NULL,
  current_session_id TEXT REFERENCES sessions(id),
  current_task_id TEXT REFERENCES tasks(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY NOT NULL,
  agent_id TEXT NOT NULL REFERENCES agents(id),
  external_session_id TEXT,
  title TEXT NOT NULL,
  workspace_path TEXT,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  archived_at INTEGER
);
CREATE TABLE IF NOT EXISTS tasks (
  goal_id TEXT REFERENCES commander_goals(id),
  id TEXT PRIMARY KEY NOT NULL,
  parent_task_id TEXT REFERENCES tasks(id),
  commander_id TEXT NOT NULL REFERENCES agents(id),
  worker_id TEXT REFERENCES agents(id),
  session_id TEXT REFERENCES sessions(id),
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  status TEXT NOT NULL,
  priority INTEGER NOT NULL,
  worktree_path TEXT,
  branch_name TEXT,
  error_message TEXT,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  completed_at INTEGER,
  request TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS seats (
  id TEXT PRIMARY KEY NOT NULL,
  slot_index INTEGER NOT NULL UNIQUE CHECK (slot_index >= 0),
  status TEXT NOT NULL CHECK (status IN ('free','allocated','active','releasing')),
  agent_id TEXT UNIQUE REFERENCES agents(id),
  task_id TEXT UNIQUE REFERENCES tasks(id),
  updated_at INTEGER NOT NULL,
  CHECK ((status = 'free' AND agent_id IS NULL AND task_id IS NULL)
      OR (status <> 'free' AND agent_id IS NOT NULL AND task_id IS NOT NULL))
);
CREATE TABLE IF NOT EXISTS events (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  agent_id TEXT NOT NULL REFERENCES agents(id),
  session_id TEXT NOT NULL REFERENCES sessions(id),
  task_id TEXT REFERENCES tasks(id),
  source TEXT NOT NULL,
  type TEXT NOT NULL,
  timestamp INTEGER NOT NULL,
  payload TEXT NOT NULL,
  raw_payload TEXT
);
CREATE TABLE IF NOT EXISTS progress_reports (
  task_id TEXT PRIMARY KEY NOT NULL REFERENCES tasks(id),
  agent_id TEXT NOT NULL REFERENCES agents(id),
  current_goal TEXT NOT NULL,
  completed TEXT NOT NULL,
  in_progress TEXT NOT NULL,
  blockers TEXT NOT NULL,
  next_steps TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY NOT NULL,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  agent_id TEXT NOT NULL REFERENCES agents(id),
  session_id TEXT REFERENCES sessions(id),
  category TEXT NOT NULL,
  title TEXT NOT NULL,
  reason_code TEXT NOT NULL,
  summary TEXT NOT NULL,
  command_or_path TEXT NOT NULL,
  diff_preview TEXT,
  status TEXT NOT NULL,
  decision_note TEXT,
  idempotency_key TEXT,
  decided_by TEXT,
  created_at INTEGER NOT NULL,
  decided_at INTEGER
);
CREATE TABLE IF NOT EXISTS commander_goals (
  id TEXT PRIMARY KEY NOT NULL,
  goal TEXT NOT NULL,
  completed_subtasks INTEGER,
  total_subtasks INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS runtime_settings (
  singleton INTEGER PRIMARY KEY NOT NULL CHECK (singleton = 1),
  max_concurrency INTEGER NOT NULL CHECK (max_concurrency BETWEEN 1 AND 32),
  default_workspace TEXT NOT NULL,
  default_worker_model TEXT NOT NULL,
  default_worker_reasoning_effort TEXT NOT NULL,
  worktree_isolation_enabled INTEGER NOT NULL,
  server_version TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS only_commander ON agents(role) WHERE role = 'commander';
CREATE INDEX IF NOT EXISTS task_events ON events(task_id, sequence);
CREATE INDEX IF NOT EXISTS session_events ON events(session_id, sequence);
CREATE INDEX IF NOT EXISTS task_queue ON tasks(status, priority DESC, created_at);

import type { WorkerBudgets } from '@pixel-net-cafe/shared';
import type SQLite from 'better-sqlite3';

const roomColumn = "room_id TEXT NOT NULL DEFAULT 'room-gemini'";
const seatTable = `CREATE TABLE IF NOT EXISTS seats (
  id TEXT PRIMARY KEY NOT NULL,
  ${roomColumn},
  slot_index INTEGER NOT NULL CHECK (slot_index >= 0),
  status TEXT NOT NULL CHECK (status IN ('free','allocated','active','releasing')),
  agent_id TEXT UNIQUE REFERENCES agents(id),
  task_id TEXT UNIQUE REFERENCES tasks(id),
  updated_at INTEGER NOT NULL,
  UNIQUE (room_id, slot_index),
  CHECK ((status = 'free' AND agent_id IS NULL AND task_id IS NULL)
      OR (status <> 'free' AND agent_id IS NOT NULL AND task_id IS NOT NULL))
)`;

export const initializeSql = `
CREATE TABLE IF NOT EXISTS agents (
  ${roomColumn},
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
  ${roomColumn},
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
  ${roomColumn},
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
${seatTable};
CREATE TABLE IF NOT EXISTS events (
  ${roomColumn},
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
  ${roomColumn},
  id TEXT PRIMARY KEY NOT NULL,
  goal TEXT NOT NULL,
  root_turn_outcome TEXT,
  completed_subtasks INTEGER,
  total_subtasks INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS runtime_settings (
  singleton INTEGER PRIMARY KEY NOT NULL CHECK (singleton = 1),
  max_concurrency INTEGER NOT NULL CHECK (max_concurrency BETWEEN 1 AND 32),
  worker_turn_budget INTEGER NOT NULL DEFAULT 0,
  worker_input_token_budget INTEGER NOT NULL DEFAULT 0,
  worker_repeat_limit INTEGER NOT NULL DEFAULT 3,
  default_workspace TEXT NOT NULL,
  default_worker_model TEXT NOT NULL,
  default_worker_reasoning_effort TEXT NOT NULL,
  worktree_isolation_enabled INTEGER NOT NULL,
  server_version TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, provider TEXT NOT NULL CHECK(provider IN ('gemini','codex')),
  commander_id TEXT NOT NULL UNIQUE REFERENCES agents(id), commander_session_id TEXT NOT NULL UNIQUE REFERENCES sessions(id),
  model TEXT, reasoning_effort TEXT, worker_settings TEXT, workspace_path TEXT NOT NULL, external_thread_id TEXT UNIQUE, auto_managed INTEGER NOT NULL,
  auto_archive INTEGER NOT NULL DEFAULT 1, completion_at INTEGER, archived_at INTEGER, archive_reason TEXT,
  status TEXT NOT NULL CHECK(status IN ('active','archived')), max_concurrency INTEGER NOT NULL CHECK(max_concurrency BETWEEN 1 AND 32),
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS codex_watch_cursors (
  thread_id TEXT PRIMARY KEY NOT NULL, room_id TEXT NOT NULL REFERENCES rooms(id), path TEXT NOT NULL,
  byte_offset INTEGER NOT NULL, skipping INTEGER NOT NULL, active INTEGER NOT NULL, terminal INTEGER NOT NULL,
  task_id TEXT REFERENCES tasks(id), last_activity INTEGER NOT NULL, metadata TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS codex_watch_archives (
  codex_home TEXT NOT NULL, thread_id TEXT NOT NULL, archived_root TEXT NOT NULL, parent_thread_id TEXT, PRIMARY KEY(codex_home,thread_id)
) WITHOUT ROWID;
DROP INDEX IF EXISTS only_commander;
CREATE INDEX IF NOT EXISTS task_events ON events(task_id, sequence);
CREATE INDEX IF NOT EXISTS session_events ON events(session_id, sequence);
CREATE INDEX IF NOT EXISTS task_queue ON tasks(status, priority DESC, created_at);
`;

export function initialize(db: SQLite.Database, budgets?: WorkerBudgets) {
  db.exec(initializeSql);
  const runtimeColumns = new Set((db.pragma('table_info(runtime_settings)') as { name: string }[]).map(c => c.name));
  for (const [column, key, initial] of [
    ['worker_turn_budget', 'workerTurnBudget', budgets?.workerTurnBudget ?? 0],
    ['worker_input_token_budget', 'workerInputTokenBudget', budgets?.workerInputTokenBudget ?? 0],
    ['worker_repeat_limit', 'workerRepeatLimit', budgets?.workerRepeatLimit ?? 3],
  ] as const) {
    if (runtimeColumns.has(column)) continue;
    const fallback = key === 'workerRepeatLimit' ? 3 : 0;
    db.exec('ALTER TABLE runtime_settings ADD COLUMN ' + column + ' INTEGER NOT NULL DEFAULT ' + fallback);
    db.prepare('UPDATE runtime_settings SET ' + column + '=?').run(initial);
    // Existing rooms, like new ones, keep independent limits when the lobby changes.
    db.prepare(`UPDATE rooms SET worker_settings=json_insert(coalesce(worker_settings,'{}'),?,?)
      WHERE id<>'room-gemini'`).run('$.' + key, initial);
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('codex_watch_archives') WHERE name='parent_thread_id'").get())
    db.exec('ALTER TABLE codex_watch_archives ADD COLUMN parent_thread_id TEXT');
  if (!db.prepare("SELECT 1 FROM pragma_table_info('commander_goals') WHERE name='root_turn_outcome'").get())
    db.exec('ALTER TABLE commander_goals ADD COLUMN root_turn_outcome TEXT');
  if (!db.prepare("SELECT 1 FROM pragma_table_info('commander_goals') WHERE name='archived_at'").get())
    db.exec('ALTER TABLE commander_goals ADD COLUMN archived_at INTEGER');
  const roomColumns = new Set((db.pragma('table_info(rooms)') as { name: string }[]).map(column => column.name));
  for (const [name, definition] of Object.entries({
    auto_archive: 'INTEGER NOT NULL DEFAULT 1', completion_at: 'INTEGER', archived_at: 'INTEGER', archive_reason: 'TEXT',
  })) {
    if (!roomColumns.has(name)) db.exec('ALTER TABLE rooms ADD COLUMN ' + name + ' ' + definition);
  }
  const roomInfo = (table: string) => (db.pragma('table_info(' + table + ')') as { name: string; notnull: number }[])
    .find(c => c.name === 'room_id');
  for (const table of ['agents', 'sessions', 'tasks', 'commander_goals', 'events']) {
    const column = roomInfo(table);
    if (!column) db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + roomColumn);
    else if (!column.notnull) db.exec("UPDATE " + table + " SET room_id='room-gemini' WHERE room_id IS NULL");
  }
  if (!roomColumns.has('completion_at')) db.exec(`UPDATE rooms AS r SET completion_at=(
    SELECT g.updated_at FROM commander_goals g WHERE g.id=(
      SELECT newest.id FROM commander_goals newest WHERE newest.room_id=r.id ORDER BY newest.rowid DESC LIMIT 1
    ) AND g.root_turn_outcome='completed')
    WHERE r.status='active' AND r.provider='codex' AND r.auto_managed=1 AND EXISTS (
      SELECT 1 FROM codex_watch_cursors c WHERE c.room_id=r.id AND c.thread_id=r.external_thread_id
        AND c.active=0 AND c.terminal=1 AND coalesce(json_extract(c.metadata,'$.staleReleased'),0)=0
    )`);
  const seatRoom = roomInfo('seats');
  const uniqueSlots = db.prepare(`SELECT group_concat(i.name, ',' ORDER BY i.seqno) AS columns FROM pragma_index_list('seats') idx
    JOIN pragma_index_info(idx.name) i WHERE idx.[unique] = 1 GROUP BY idx.name`).all() as { columns: string }[];
  if (!seatRoom?.notnull || uniqueSlots.some(k => k.columns === 'slot_index') || !uniqueSlots.some(k => k.columns === 'room_id,slot_index')) {
    db.exec(`ALTER TABLE seats RENAME TO seats_legacy;
      ${seatTable};
      INSERT INTO seats (id,room_id,slot_index,status,agent_id,task_id,updated_at)
        SELECT id,${seatRoom ? "coalesce(room_id,'room-gemini')" : "'room-gemini'"},slot_index,status,agent_id,task_id,updated_at FROM seats_legacy;
      DROP TABLE seats_legacy;`);
  }
  db.exec(`CREATE INDEX IF NOT EXISTS room_events ON events(room_id,sequence);
    CREATE INDEX IF NOT EXISTS room_tasks ON tasks(room_id,status);
    CREATE INDEX IF NOT EXISTS room_dispatch_key ON tasks(room_id,json_extract(request,'$.dispatchKey'));
    CREATE INDEX IF NOT EXISTS room_session_type_events ON events(room_id,session_id,type,sequence);
    CREATE INDEX IF NOT EXISTS room_goals ON commander_goals(room_id,updated_at);
    CREATE INDEX IF NOT EXISTS external_sessions ON sessions(external_session_id);`);
  const now = Date.now();
  db.prepare(`INSERT INTO agents(id,name,role,provider,status,avatar_variant,model_metadata,created_at,updated_at)
    VALUES ('commander-gemini','Gemini Commander','commander','gemini','idle','commander_catgirl',?,?,?)
    ON CONFLICT(id) DO NOTHING`).run(JSON.stringify({ requestedModel: null, requestedReasoningEffort: null,
      actualModel: null, actualReasoningEffort: null, verification: 'unknown', lastVerifiedAt: null }), now, now);
  db.prepare(`INSERT INTO sessions(id,agent_id,title,status,created_at,updated_at)
    VALUES ('session-commander-gemini','commander-gemini','店长调度','active',?,?) ON CONFLICT(id) DO NOTHING`).run(now, now);
  db.prepare(`UPDATE agents SET current_session_id='session-commander-gemini'
    WHERE id='commander-gemini' AND current_session_id IS NULL`).run();
  db.prepare(`INSERT INTO rooms(id,name,provider,commander_id,commander_session_id,workspace_path,external_thread_id,
    auto_managed,status,max_concurrency,created_at,updated_at) VALUES ('room-gemini','Gemini 主店','gemini','commander-gemini','session-commander-gemini',
    coalesce((SELECT default_workspace FROM runtime_settings),'.'),NULL,0,'active',
    coalesce((SELECT max_concurrency FROM runtime_settings),4),?,?) ON CONFLICT(id) DO NOTHING`).run(now,now);
  db.exec("UPDATE rooms SET auto_archive=0 WHERE id='room-gemini' AND auto_archive=1");
}

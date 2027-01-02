import { sql } from 'drizzle-orm';
import { check, index, integer, sqliteTable, text, uniqueIndex, type AnySQLiteColumn } from 'drizzle-orm/sqlite-core';
import type { Agent, AgentEvent, Approval, CommanderGoalState, ModelMetadata, Room, RuntimeSettings, WorkerBudgets, Seat, Session, Task } from '@pixel-net-cafe/shared';

export interface DispatchOptions {
  workerId: string | null;
  sessionId: string | null;
  workspacePath: string;
  requestedModel: string;
  requestedReasoningEffort: string;
  mode: 'review' | 'change';
  baseRef?: string;
  subdirectory?: string;
}

export const rooms = sqliteTable('rooms', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  provider: text('provider').$type<Room['provider']>().notNull(),
  commanderId: text('commander_id').notNull().unique().references((): AnySQLiteColumn => agents.id),
  commanderSessionId: text('commander_session_id').notNull().unique().references((): AnySQLiteColumn => sessions.id),
  workspacePath: text('workspace_path').notNull(),
  model: text('model'),
  reasoningEffort: text('reasoning_effort'),
  workerSettings: text('worker_settings', { mode: 'json' }).$type<Pick<RuntimeSettings,
    'defaultWorkerModel' | 'defaultWorkerReasoningEffort' | 'worktreeIsolationEnabled'> & Partial<WorkerBudgets> & { defaultWorkspace?: string }>(),
  externalThreadId: text('external_thread_id').unique(),
  autoManaged: integer('auto_managed', { mode: 'boolean' }).notNull(),
  autoArchive: integer('auto_archive', { mode: 'boolean' }).notNull().default(true),
  completionAt: integer('completion_at'),
  archivedAt: integer('archived_at'),
  archiveReason: text('archive_reason').$type<NonNullable<Room['archiveReason']>>(),
  status: text('status').$type<Room['status']>().notNull(),
  maxConcurrency: integer('max_concurrency').notNull(),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});
const roomColumn = () => text('room_id').notNull().default('room-gemini');

export const agents = sqliteTable('agents', {
  roomId: roomColumn(),
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  role: text('role').$type<Agent['role']>().notNull(),
  provider: text('provider').$type<Agent['provider']>().notNull(),
  status: text('status').$type<Agent['status']>().notNull(),
  avatarVariant: text('avatar_variant').notNull(),
  modelMetadata: text('model_metadata', { mode: 'json' }).$type<ModelMetadata>().notNull(),
  currentSessionId: text('current_session_id').references((): AnySQLiteColumn => sessions.id),
  currentTaskId: text('current_task_id').references((): AnySQLiteColumn => tasks.id),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export const sessions = sqliteTable('sessions', {
  roomId: roomColumn(),
  id: text('id').primaryKey(),
  agentId: text('agent_id').notNull().references((): AnySQLiteColumn => agents.id),
  externalSessionId: text('external_session_id'),
  title: text('title').notNull(),
  workspacePath: text('workspace_path'),
  status: text('status').$type<Session['status']>().notNull(),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
  archivedAt: integer('archived_at'),
});

export const tasks = sqliteTable('tasks', {
  roomId: roomColumn(),
  goalId: text('goal_id').references((): AnySQLiteColumn => commanderGoals.id),
  id: text('id').primaryKey(),
  parentTaskId: text('parent_task_id').references((): AnySQLiteColumn => tasks.id),
  commanderId: text('commander_id').notNull().references((): AnySQLiteColumn => agents.id),
  workerId: text('worker_id').references((): AnySQLiteColumn => agents.id),
  sessionId: text('session_id').references((): AnySQLiteColumn => sessions.id),
  title: text('title').notNull(),
  description: text('description').notNull(),
  status: text('status').$type<Task['status']>().notNull(),
  priority: integer('priority').notNull(),
  worktreePath: text('worktree_path'),
  branchName: text('branch_name'),
  errorMessage: text('error_message'),
  createdAt: integer('created_at').notNull(),
  startedAt: integer('started_at'),
  completedAt: integer('completed_at'),
  request: text('request', { mode: 'json' }).$type<DispatchOptions>().notNull(),
}, t => [index('task_queue').on(t.status, t.priority, t.createdAt),
  index('room_tasks').on(t.roomId, t.status),
  index('room_dispatch_key').on(t.roomId, sql`json_extract(${t.request},'$.dispatchKey')`)]);

export const seats = sqliteTable('seats', {
  roomId: roomColumn(),
  id: text('id').primaryKey(),
  slotIndex: integer('slot_index').notNull(),
  status: text('status').$type<Seat['status']>().notNull(),
  agentId: text('agent_id').unique().references((): AnySQLiteColumn => agents.id),
  taskId: text('task_id').unique().references((): AnySQLiteColumn => tasks.id),
  updatedAt: integer('updated_at').notNull(),
}, t => [
  uniqueIndex('room_slot').on(t.roomId, t.slotIndex),
  check('valid_slot', sql`${t.slotIndex} >= 0`),
  check('valid_status', sql`${t.status} in ('free','allocated','active','releasing')`),
  check('seat_occupancy', sql`(${t.status} = 'free' and ${t.agentId} is null and ${t.taskId} is null)
    or (${t.status} <> 'free' and ${t.agentId} is not null and ${t.taskId} is not null)`),
]);

export const events = sqliteTable('events', {
  roomId: roomColumn(),
  sequence: integer('sequence').primaryKey({ autoIncrement: true }),
  id: text('id').notNull().unique(),
  agentId: text('agent_id').notNull().references((): AnySQLiteColumn => agents.id),
  sessionId: text('session_id').notNull().references((): AnySQLiteColumn => sessions.id),
  taskId: text('task_id').references((): AnySQLiteColumn => tasks.id),
  source: text('source').$type<AgentEvent['source']>().notNull(),
  type: text('type').$type<AgentEvent['type']>().notNull(),
  timestamp: integer('timestamp').notNull(),
  payload: text('payload', { mode: 'json' }).$type<unknown>().notNull(),
  rawPayload: text('raw_payload', { mode: 'json' }).$type<unknown>(),
}, t => [index('task_events').on(t.taskId, t.sequence), index('session_events').on(t.sessionId, t.sequence),
  index('room_session_type_events').on(t.roomId, t.sessionId, t.type, t.sequence)]);

export const progressReports = sqliteTable('progress_reports', {
  taskId: text('task_id').primaryKey().references((): AnySQLiteColumn => tasks.id),
  agentId: text('agent_id').notNull().references((): AnySQLiteColumn => agents.id),
  currentGoal: text('current_goal').notNull(),
  completed: text('completed', { mode: 'json' }).$type<string[]>().notNull(),
  inProgress: text('in_progress', { mode: 'json' }).$type<string[]>().notNull(),
  blockers: text('blockers', { mode: 'json' }).$type<string[]>().notNull(),
  nextSteps: text('next_steps', { mode: 'json' }).$type<string[]>().notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export const approvals = sqliteTable('approvals', {
  id: text('id').primaryKey(),
  taskId: text('task_id').notNull().references((): AnySQLiteColumn => tasks.id),
  agentId: text('agent_id').notNull().references((): AnySQLiteColumn => agents.id),
  sessionId: text('session_id').references((): AnySQLiteColumn => sessions.id),
  category: text('category').$type<Approval['category']>().notNull(),
  title: text('title').notNull(),
  reasonCode: text('reason_code').notNull(),
  summary: text('summary').notNull(),
  commandOrPath: text('command_or_path').notNull(),
  diffPreview: text('diff_preview'),
  status: text('status').$type<Approval['status']>().notNull(),
  decisionNote: text('decision_note'),
  idempotencyKey: text('idempotency_key'),
  decidedBy: text('decided_by'),
  createdAt: integer('created_at').notNull(),
  decidedAt: integer('decided_at'),
});

export const commanderGoals = sqliteTable('commander_goals', {
  roomId: roomColumn(),
  id: text('id').primaryKey(),
  goal: text('goal').notNull(),
  rootTurnOutcome: text('root_turn_outcome').$type<NonNullable<CommanderGoalState['rootTurnOutcome']>>(),
  completedSubtasks: integer('completed_subtasks'),
  totalSubtasks: integer('total_subtasks'),
  archivedAt: integer('archived_at'),
  updatedAt: integer('updated_at').notNull(),
});

export const runtimeSettings = sqliteTable('runtime_settings', {
  singleton: integer('singleton').primaryKey(),
  workerTurnBudget: integer('worker_turn_budget').notNull().default(0),
  workerInputTokenBudget: integer('worker_input_token_budget').notNull().default(0),
  workerRepeatLimit: integer('worker_repeat_limit').notNull().default(3),
  maxConcurrency: integer('max_concurrency').notNull(),
  defaultWorkspace: text('default_workspace').notNull(),
  defaultWorkerModel: text('default_worker_model').notNull(),
  defaultWorkerReasoningEffort: text('default_worker_reasoning_effort').notNull(),
  worktreeIsolationEnabled: integer('worktree_isolation_enabled', { mode: 'boolean' }).notNull(),
  serverVersion: text('server_version').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, t => [
  check('single_settings_row', sql`${t.singleton} = 1`),
  check('valid_concurrency', sql`${t.maxConcurrency} between 1 and 32`),
]);

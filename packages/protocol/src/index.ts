import { z } from 'zod';

export const AgentRoleSchema = z.enum(['commander', 'worker']);
export const AgentProviderSchema = z.enum(['gemini', 'codex']);
export const AgentStatusSchema = z.enum(['idle', 'starting', 'running', 'waiting', 'error', 'offline']);
export const ModelVerificationStatusSchema = z.enum(['confirmed', 'pending', 'unknown']);

export const ModelMetadataSchema = z.object({
  requestedModel: z.string().nullable(),
  actualModel: z.string().nullable(),
  requestedReasoningEffort: z.string().nullable(),
  actualReasoningEffort: z.string().nullable(),
  verification: ModelVerificationStatusSchema,
  lastVerifiedAt: z.number().nullable(),
});

export const AgentSchema = z.object({
  id: z.string(),
  name: z.string(),
  role: AgentRoleSchema,
  provider: AgentProviderSchema,
  status: AgentStatusSchema,
  avatarVariant: z.string(),
  modelMetadata: ModelMetadataSchema,
  currentSessionId: z.string().nullable(),
  currentTaskId: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

export const SessionStatusSchema = z.enum(['active', 'paused', 'completed', 'archived', 'failed']);

export const SessionSchema = z.object({
  id: z.string(),
  agentId: z.string(),
  externalSessionId: z.string().nullable(),
  title: z.string(),
  workspacePath: z.string().nullable(),
  status: SessionStatusSchema,
  createdAt: z.number(),
  updatedAt: z.number(),
  archivedAt: z.number().nullable(),
});

export const TaskStatusSchema = z.enum([
  'queued',
  'starting',
  'running',
  'waiting',
  'completed',
  'failed',
  'cancelled',
]);

export const TaskSchema = z.object({
  roomId: z.string().optional(),
  resultUnconfirmed: z.boolean().optional(),
  id: z.string(),
  externalSource: z.string().nullable().optional(),
  parentTaskId: z.string().nullable(),
  commanderId: z.string(),
  workerId: z.string().nullable(),
  sessionId: z.string().nullable(),
  title: z.string(),
  description: z.string(),
  status: TaskStatusSchema,
  priority: z.number(),
  worktreePath: z.string().nullable(),
  branchName: z.string().nullable(),
  errorMessage: z.string().nullable(),
  createdAt: z.number(),
  startedAt: z.number().nullable(),
  completedAt: z.number().nullable(),
  archivedAt: z.number().nullable().optional(),
});

export const SeatStatusSchema = z.enum(['free', 'allocated', 'active', 'releasing']);

export const SeatSchema = z.object({
  roomId: z.string().optional(),
  id: z.string(),
  slotIndex: z.number().int().nonnegative(),
  status: SeatStatusSchema,
  agentId: z.string().nullable(),
  taskId: z.string().nullable(),
  updatedAt: z.number(),
});

export const ProgressReportSchema = z.object({
  taskId: z.string(),
  agentId: z.string(),
  currentGoal: z.string(),
  completed: z.array(z.string()),
  inProgress: z.array(z.string()),
  blockers: z.array(z.string()),
  nextSteps: z.array(z.string()),
  updatedAt: z.number(),
});

export const AgentEventSourceSchema = z.enum(['gemini', 'codex', 'backend']);

export const AgentEventTypeSchema = z.enum([
  'message',
  'tool_start',
  'tool_end',
  'file_change',
  'plan_update',
  'progress',
  'model_change',
  'status_change',
  'approval',
  'error',
  'seat_change',
  'queue_change',
]);

export const AgentEventSchema = z.object({
  roomId: z.string().optional(),
  id: z.string(),
  sequence: z.number().int().nonnegative(),
  agentId: z.string(),
  sessionId: z.string(),
  taskId: z.string().nullable(),
  source: AgentEventSourceSchema,
  type: AgentEventTypeSchema,
  timestamp: z.number(),
  payload: z.unknown(),
  rawPayload: z.unknown().optional(),
});

export const ApprovalCategorySchema = z.enum([
  'delete_file',
  'modify_main_branch',
  'system_command',
  'external_publish',
  'outside_workspace',
  'other',
]);

export const ApprovalStatusSchema = z.enum(['pending', 'approved', 'rejected', 'expired']);

export const ApprovalSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  agentId: z.string(),
  sessionId: z.string().nullable(),
  category: ApprovalCategorySchema,
  title: z.string(),
  reasonCode: z.string(),
  summary: z.string(),
  commandOrPath: z.string(),
  diffPreview: z.string().nullable(),
  status: ApprovalStatusSchema,
  decisionNote: z.string().nullable(),
  idempotencyKey: z.string().nullable(),
  decidedBy: z.string().nullable(),
  createdAt: z.number(),
  decidedAt: z.number().nullable(),
});

export const CommanderGoalHistoryEntrySchema = z.object({
  id: z.string(),
  goal: z.string(),
  updatedAt: z.number(),
});

export const CommanderGoalStateSchema = z.object({
  currentGoal: z.string(),
  rootTurnOutcome: z.enum(['running', 'completed', 'aborted', 'failed']).nullish(),
  completedSubtasks: z.number().int().nonnegative(),
  totalSubtasks: z.number().int().nonnegative(),
  updatedAt: z.number(),
  history: z.array(CommanderGoalHistoryEntrySchema),
});

const workerLimit = z.number().int().nonnegative().safe();
export const RuntimeSettingsSchema = z.object({
  workerTurnBudget: workerLimit,
  workerInputTokenBudget: workerLimit,
  workerRepeatLimit: workerLimit,
  maxConcurrency: z.number().int().min(1).max(32),
  defaultWorkspace: z.string(),
  defaultWorkerModel: z.string(),
  defaultWorkerReasoningEffort: z.string(),
  worktreeIsolationEnabled: z.boolean(),
  serverVersion: z.string(),
  updatedAt: z.number(),
});

const quotaPercent = z.number().min(0).max(100);
const quotaTimestamp = z.number().int().nonnegative();
export const ProviderQuotaStatusSchema = z.enum(['available', 'stale', 'unavailable']);
export const ProviderQuotaWindowSchema = z.object({
  id: z.string(),
  label: z.string(),
  remainingPercent: quotaPercent.nullable(),
  usedPercent: quotaPercent.nullable().optional(),
  resetAt: quotaTimestamp.nullable(),
  detail: z.string().nullable().optional(),
});
export const ProviderQuotaSnapshotSchema = z.object({
  provider: AgentProviderSchema,
  status: ProviderQuotaStatusSchema,
  planLabel: z.string().nullable(),
  primaryRemainingPercent: quotaPercent.nullable(),
  windows: z.array(ProviderQuotaWindowSchema),
  source: z.string().nullable(),
  note: z.string().nullable(),
  fetchedAt: quotaTimestamp.nullable(),
});
export const ProviderQuotasStateSchema = z.object({
  gemini: ProviderQuotaSnapshotSchema,
  codex: ProviderQuotaSnapshotSchema,
  updatedAt: quotaTimestamp,
});

export const RoomIdSchema = z.string().trim().min(1).max(200);
const roomName = z.string().trim().min(1).max(200);
const capacity = z.number().int().min(1).max(32);
export const RoomSchema = z.object({
  id: RoomIdSchema, name: roomName, provider: AgentProviderSchema, commanderId: z.string(),
  commanderSessionId: z.string(), workspacePath: z.string(), externalThreadId: z.string().nullable(),
  autoManaged: z.boolean(), autoArchive: z.boolean().optional(), archivedAt: z.number().nullable().optional(),
  archiveReason: z.enum(['completed', 'manual']).nullable().optional(),
  status: z.enum(['active', 'archived']), maxConcurrency: capacity,
  createdAt: z.number(), updatedAt: z.number(),
});
export const RoomSummarySchema = RoomSchema.extend({
  commanderStatus: AgentStatusSchema, avatarVariant: z.string(), modelMetadata: ModelMetadataSchema,
  currentGoal: z.string(), activeSeats: z.number().int().nonnegative(), queuedTaskCount: z.number().int().nonnegative(),
  pendingApprovalCount: z.number().int().nonnegative(), archivedGoalCount: z.number().int().nonnegative().optional(),
});
const archivedGoal = z.object({ id: z.string().min(1).max(200), title: z.string() });
export const ArchivedRoomSchema = RoomSchema.extend({ taskCount: z.number().int().nonnegative(), goal: archivedGoal.optional() });
export const ArchivedRoomDetailSchema = z.object({ room: RoomSchema, reply: z.string().nullable(), tasks: TaskSchema.array(), goal: archivedGoal.optional() });
export const ArchiveSearchSchema = z.object({ provider: AgentProviderSchema.optional(), q: z.string().trim().max(200).optional() }).strict();
export const UpdateRoomRequestSchema = z.object({
  autoArchive: z.boolean().optional(),
  externalThreadId: z.string().trim().min(1).max(200).regex(/^[^-]/).optional(),
  name: roomName.optional(), maxConcurrency: capacity.optional(),
  model: z.string().trim().min(1).max(200).optional(), reasoningEffort: z.string().trim().min(1).max(64).nullish(),
}).strict();
export const roomEffortSupported = (provider: z.infer<typeof AgentProviderSchema>, effort?: string | null) =>
  provider !== 'gemini' || effort == null;
const effortIssue = { path: ['reasoningEffort'], message: 'Gemini CLI 不支持配置推理强度' };
export const updateRoomRequestSchemaFor = (provider: z.infer<typeof AgentProviderSchema>) =>
  UpdateRoomRequestSchema.refine(input => roomEffortSupported(provider, input.reasoningEffort), effortIssue);
export const CreateRoomRequestSchema = UpdateRoomRequestSchema.extend({
  name: roomName, provider: AgentProviderSchema, workspacePath: z.string().trim().min(1).max(2000).optional(),
}).strict().refine(input => roomEffortSupported(input.provider, input.reasoningEffort), effortIssue);
export const CodexWatchAutoRoomPolicySchema = z.enum(['subagents', 'all']);
export const UpdateCodexWatcherPolicyRequestSchema = z.object({ autoRoomPolicy: CodexWatchAutoRoomPolicySchema }).strict();
export const CodexWatcherStatusSchema = z.object({
  autoRoomPolicy: CodexWatchAutoRoomPolicySchema.optional(),
  mode: z.enum(['auto', 'disabled']), running: z.boolean(), trackedRooms: z.number().int().nonnegative(),
  trackedWorkers: z.number().int().nonnegative(), lastScanAt: z.number().nullable(), error: z.string().nullable(),
});
export const CodexWatcherPolicyStatusSchema = CodexWatcherStatusSchema.extend({ autoRoomPolicy: CodexWatchAutoRoomPolicySchema });

// API-01: Atomic Snapshot
export const SystemSnapshotSchema = z.object({
  activeRoomId: RoomIdSchema.optional(), rooms: RoomSummarySchema.array().optional(), codexWatcher: CodexWatcherStatusSchema.optional(),
  latestSequence: z.number().int().nonnegative(),
  latestEvent: AgentEventSchema.nullish(),
  serverTime: z.number(),
  commander: z.object({
    agent: AgentSchema,
    goal: CommanderGoalStateSchema,
  }),
  agents: z.array(AgentSchema),
  sessions: z.array(SessionSchema),
  tasks: z.array(TaskSchema),
  queuedTaskCount: z.number().int().nonnegative(),
  seats: z.array(SeatSchema),
  pendingApprovals: z.array(ApprovalSchema),
  progressByTaskId: z.record(z.string(), ProgressReportSchema),
  runtimeSettings: RuntimeSettingsSchema,
  providerQuotas: ProviderQuotasStateSchema,
});

// API-04: Task Events Pagination Query & Response
export const TaskEventsQuerySchema = z.object({
  beforeSeq: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  types: z.string().optional(),
});

export const PaginatedEventsResponseSchema = z.object({
  items: z.array(AgentEventSchema),
  nextBeforeSeq: z.number().int().positive().nullable(),
  hasMore: z.boolean(),
  totalCount: z.number().int().nonnegative().optional(),
});

// API-05: Diff Summary & Single File Diff
export const DiffFileStatusSchema = z.enum(['added', 'modified', 'deleted', 'renamed']);

export const DiffFileSummarySchema = z.object({
  path: z.string(),
  status: DiffFileStatusSchema,
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  oldPath: z.string().nullable().optional(),
});

export const TaskDiffSummarySchema = z.object({
  taskId: z.string(),
  worktreePath: z.string().nullable(),
  baseRef: z.string().nullable(),
  files: z.array(DiffFileSummarySchema),
  totalAdditions: z.number().int().nonnegative(),
  totalDeletions: z.number().int().nonnegative(),
  generatedAt: z.number(),
});

export const TaskFileDiffSchema = z.object({
  taskId: z.string(),
  path: z.string(),
  status: DiffFileStatusSchema,
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  patch: z.string(),
  truncated: z.boolean(),
});

// API-06: Approval Decision (Idempotent)
export const ApprovalDecisionRequestSchema = z.object({
  decision: z.enum(['approved', 'rejected']),
  idempotencyKey: z.string().min(1).max(128),
  note: z.string().max(1000).optional(),
  decidedBy: z.string().max(64).default('owner'),
});

// API-07: Runtime Settings Update
export const UpdateRuntimeSettingsRequestSchema = z.object({
  workerTurnBudget: workerLimit.optional(),
  workerInputTokenBudget: workerLimit.optional(),
  workerRepeatLimit: workerLimit.optional(),
  maxConcurrency: z.number().int().min(1).max(32).optional(),
  defaultWorkspace: z.string().min(1).optional(),
  defaultWorkerModel: z.string().min(1).optional(),
  defaultWorkerReasoningEffort: z.string().min(1).optional(),
  worktreeIsolationEnabled: z.boolean().optional(),
});

// Task & Commander Action Requests
export const CreateTaskRequestSchema = z.object({
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
  title: z.string().min(1).max(200),
  description: z.string().min(1).max(20000),
  parentTaskId: z.string().nullable().optional(),
  priority: z.number().int().min(0).max(100).default(50),
  workerId: z.string().nullable().optional(),
  sessionId: z.string().nullable().optional(),
  requestedModel: z.string().nullable().optional(),
  requestedReasoningEffort: z.string().nullable().optional(),
  workspacePath: z.string().nullable().optional(),
  mode: z.enum(['review', 'change']).default('change'),
});

export const SteerTaskRequestSchema = z.object({
  instruction: z.string().min(1).max(10000),
});

export const InterruptTaskRequestSchema = z.object({
  reason: z.string().max(500).optional(),
});

export const UpdateCommanderGoalRequestSchema = z.object({
  goal: z.string().min(1).max(500),
  completedSubtasks: z.number().int().nonnegative().optional(),
  totalSubtasks: z.number().int().nonnegative().optional(),
});

export const CommanderCommandRequestSchema = z.object({
  instruction: z.string().min(1).max(10000),
  workspacePath: z.string().optional(),
});

export const CreateApprovalRequestSchema = z.object({
  taskId: z.string().min(1),
  agentId: z.string().min(1),
  sessionId: z.string().nullable().optional(),
  category: ApprovalCategorySchema,
  title: z.string().min(1).max(200),
  reasonCode: z.string().min(1).max(100),
  summary: z.string().min(1).max(2000),
  commandOrPath: z.string().min(1).max(2000),
  diffPreview: z.string().max(20000).nullable().optional(),
});

// External Run Bridge (Antigravity / run-codex.mjs live sync)
export const ExternalRunStartRequestSchema = z.object({
  logicalTaskId: z.string().min(1).max(200).optional(),
  requestKey: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  runKey: z.string().min(1).max(200).optional(),
  title: z.string().min(1).max(200),
  description: z.string().max(20000).default(''),
  workspacePath: z.string().min(1).max(2000).optional(),
  mode: z.enum(['review', 'change']).default('change'),
  requestedModel: z.string().min(1).max(200).nullable().optional(),
  requestedReasoningEffort: z.string().min(1).max(64).nullable().optional(),
  externalSessionId: z.string().trim().min(1).max(200).regex(/^[^-]/).nullable().optional(),
  commanderGoal: z.string().trim().min(1).max(500).nullable().optional(),
  commanderModel: z.string().trim().min(1).max(200).nullable().optional(),
  commanderReasoningEffort: z.string().trim().min(1).max(64).nullable().optional(),
  pid: z.number().int().positive().nullable().optional(),
  source: z.string().trim().min(1).max(64).refine(source => source !== 'codex-watch', 'codex-watch 是监听器专用来源').default('run-codex'),
});

export const ExternalRunStartResponseSchema = z.object({
  taskId: z.string(),
  sessionId: z.string(),
  agentId: z.string(),
  seatId: z.string().nullable(),
});

export const ExternalRunEventItemSchema = z.object({
  type: z.enum(['tool_start', 'tool_end', 'file_change', 'plan_update', 'message', 'error', 'status_change']),
  payload: z.record(z.string(), z.unknown()),
  rawPayload: z.unknown().optional(),
});

export const ExternalRunEventsRequestSchema = z.object({
  batchSeq: z.number().int().nonnegative().safe().optional(),
  externalSessionId: ExternalRunStartRequestSchema.shape.externalSessionId,
  actualModel: z.string().trim().min(1).max(200).nullable().optional(),
  actualReasoningEffort: z.string().trim().min(1).max(64).nullable().optional(),
  events: z.array(ExternalRunEventItemSchema.strict()).max(200).optional(),
  progress: ProgressReportSchema.omit({ taskId: true, agentId: true, updatedAt: true }).optional(),
});

export const ExternalRunFinishRequestSchema = z.object({
  status: z.enum(['completed', 'failed', 'cancelled']),
  message: z.string().max(4000).nullable().optional(),
  summary: z.string().max(4000).nullable().optional(),
});

// WS Protocol Frames
export const WsServerFrameSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('snapshot'), data: SystemSnapshotSchema }),
  z.object({ kind: z.literal('rooms_update'), rooms: RoomSummarySchema.array(), codexWatcher: CodexWatcherStatusSchema.optional() }),
  z.object({ kind: z.literal('quota_update'), data: ProviderQuotasStateSchema }),
  z.object({ kind: z.literal('event'), data: AgentEventSchema }),
  z.object({ kind: z.literal('events_batch'), data: z.array(AgentEventSchema) }),
  z.object({
    kind: z.literal('seat_change'),
    sequence: z.number().int().nonnegative(),
    seat: SeatSchema,
    reason: z.string(),
    timestamp: z.number(),
    event: AgentEventSchema.optional(),
  }),
  z.object({
    kind: z.literal('queue_change'),
    sequence: z.number().int().nonnegative(),
    queuedTaskCount: z.number().int().nonnegative(),
    queuedTaskIds: z.array(z.string()),
    timestamp: z.number(),
    event: AgentEventSchema.optional(),
  }),
  z.object({
    kind: z.literal('heartbeat'),
    serverTime: z.number(),
    latestSequence: z.number().int().nonnegative(),
  }),
  z.object({
    kind: z.literal('error'),
    code: z.string(),
    message: z.string(),
  }),
]);

export const WsClientFrameSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('resume'), lastSequence: z.number().int().nonnegative() }),
  z.object({ kind: z.literal('ping'), clientTime: z.number() }),
]);

const observedCount = z.number().int().nonnegative().safe().nullable();
export const UsageSummarySchema = z.object({
  status:z.enum(['unknown','partial','complete']),
  requests:observedCount, inputTokens:observedCount, cachedInputTokens:observedCount,
  uncachedInputTokens:observedCount, outputTokens:observedCount, reasoningOutputTokens:observedCount,
  cacheHitRate:z.number().min(0).max(1).nullable(),
});

export const WaitForTasksRequestSchema = z.object({
  taskIds: z.array(z.string().trim().min(1).max(200)).min(1).max(32)
    .refine(ids => new Set(ids).size === ids.length, '任务编号不能重复'),
  mode: z.enum(['all','any']).default('all'),
  timeoutMs: z.number().int().min(30_000).max(240_000).default(180_000),
}).strict();

export const COMMANDER_MCP_TOOLS = [
  'list_agents',
  'get_agent_status',
  'get_agent_events',
  'get_agent_progress',
  'wait_for_tasks',
  'dispatch_task',
  'steer_agent',
  'interrupt_agent',
  'get_agent_diff',
  'report_commander_goal',
  'request_approval',
] as const;

export type CommanderMcpToolName = (typeof COMMANDER_MCP_TOOLS)[number];

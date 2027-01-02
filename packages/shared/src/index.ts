export type AgentRole = 'commander' | 'worker';
export type AgentProvider = 'gemini' | 'codex';
export type AgentStatus = 'idle' | 'starting' | 'running' | 'waiting' | 'error' | 'offline';

export type AvatarVariant =
  | 'commander_gpt'
  | 'commander_catgirl'
  | 'dragon_violet'
  | 'dragon_emerald'
  | 'dragon_sky'
  | 'dragon_amber';

export type ModelVerificationStatus = 'confirmed' | 'pending' | 'unknown';

export interface ModelMetadata {
  requestedModel: string | null;
  actualModel: string | null;
  requestedReasoningEffort: string | null;
  actualReasoningEffort: string | null;
  verification: ModelVerificationStatus;
  lastVerifiedAt: number | null;
}

export interface Agent {
  id: string;
  name: string;
  role: AgentRole;
  provider: AgentProvider;
  status: AgentStatus;
  avatarVariant: string;
  modelMetadata: ModelMetadata;
  currentSessionId: string | null;
  currentTaskId: string | null;
  createdAt: number;
  updatedAt: number;
}

export type SessionStatus = 'active' | 'paused' | 'completed' | 'archived' | 'failed';

export interface Session {
  id: string;
  agentId: string;
  externalSessionId: string | null;
  title: string;
  workspacePath: string | null;
  status: SessionStatus;
  createdAt: number;
  updatedAt: number;
  archivedAt: number | null;
}

export type TaskStatus =
  | 'queued'
  | 'starting'
  | 'running'
  | 'waiting'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface Task {
  roomId?: string;
  /** The local execution/observation ended without a reliable worker outcome. */
  resultUnconfirmed?: boolean;
  id: string;
  externalSource?: string | null;
  parentTaskId: string | null;
  commanderId: string;
  workerId: string | null;
  sessionId: string | null;
  title: string;
  description: string;
  status: TaskStatus;
  priority: number;
  worktreePath: string | null;
  branchName: string | null;
  errorMessage: string | null;
  createdAt: number;
  startedAt: number | null;
  completedAt: number | null;
  archivedAt?: number | null;
}

export type SeatStatus = 'free' | 'allocated' | 'active' | 'releasing';

export interface Seat {
  roomId?: string;
  id: string;
  slotIndex: number;
  status: SeatStatus;
  agentId: string | null;
  taskId: string | null;
  updatedAt: number;
}

export interface ProgressReport {
  taskId: string;
  agentId: string;
  currentGoal: string;
  completed: string[];
  inProgress: string[];
  blockers: string[];
  nextSteps: string[];
  updatedAt: number;
}

export type AgentEventSource = 'gemini' | 'codex' | 'backend';

export type AgentEventType =
  | 'message'
  | 'tool_start'
  | 'tool_end'
  | 'file_change'
  | 'plan_update'
  | 'progress'
  | 'model_change'
  | 'status_change'
  | 'approval'
  | 'error'
  | 'seat_change'
  | 'queue_change';

export interface AgentEvent {
  roomId?: string;
  id: string;
  sequence: number;
  agentId: string;
  sessionId: string;
  taskId: string | null;
  source: AgentEventSource;
  type: AgentEventType;
  timestamp: number;
  payload: unknown;
  rawPayload?: unknown;
}

export type ApprovalCategory =
  | 'delete_file'
  | 'modify_main_branch'
  | 'system_command'
  | 'external_publish'
  | 'outside_workspace'
  | 'other';

export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired';

export interface Approval {
  id: string;
  taskId: string;
  agentId: string;
  sessionId: string | null;
  category: ApprovalCategory;
  title: string;
  reasonCode: string;
  summary: string;
  commandOrPath: string;
  diffPreview: string | null;
  status: ApprovalStatus;
  decisionNote: string | null;
  idempotencyKey: string | null;
  decidedBy: string | null;
  createdAt: number;
  decidedAt: number | null;
}

export interface CommanderGoalHistoryEntry {
  id: string;
  goal: string;
  updatedAt: number;
}

export interface CommanderGoalState {
  currentGoal: string;
  rootTurnOutcome?: 'running' | 'completed' | 'aborted' | 'failed' | null;
  completedSubtasks: number;
  totalSubtasks: number;
  updatedAt: number;
  history: CommanderGoalHistoryEntry[];
}

export interface WorkerBudgets {
  workerTurnBudget: number;
  workerInputTokenBudget: number;
  workerRepeatLimit: number;
}

export interface RuntimeSettings extends WorkerBudgets {
  maxConcurrency: number;
  defaultWorkspace: string;
  defaultWorkerModel: string;
  defaultWorkerReasoningEffort: string;
  worktreeIsolationEnabled: boolean;
  serverVersion: string;
  updatedAt: number;
}

export type ProviderQuotaStatus = 'available' | 'stale' | 'unavailable';

export interface ProviderQuotaWindow {
  id: string;
  label: string;
  remainingPercent: number | null;
  usedPercent?: number | null;
  resetAt: number | null;
  detail?: string | null;
}

export interface ProviderQuotaSnapshot {
  provider: AgentProvider;
  status: ProviderQuotaStatus;
  planLabel: string | null;
  primaryRemainingPercent: number | null;
  windows: ProviderQuotaWindow[];
  source: string | null;
  note: string | null;
  fetchedAt: number | null;
}

export interface ProviderQuotasState {
  gemini: ProviderQuotaSnapshot;
  codex: ProviderQuotaSnapshot;
  updatedAt: number;
}

export const DEFAULT_ROOM_ID = 'room-gemini';

export interface Room {
  id: string;
  name: string;
  provider: AgentProvider;
  commanderId: string;
  commanderSessionId: string;
  workspacePath: string;
  externalThreadId: string | null;
  autoManaged: boolean;
  autoArchive?: boolean;
  archivedAt?: number | null;
  archiveReason?: 'completed' | 'manual' | null;
  status: 'active' | 'archived';
  maxConcurrency: number;
  createdAt: number;
  updatedAt: number;
}

export interface RoomSummary extends Room {
  commanderStatus: AgentStatus;
  avatarVariant: string;
  modelMetadata: ModelMetadata;
  currentGoal: string;
  activeSeats: number;
  queuedTaskCount: number;
  pendingApprovalCount: number;
  archivedGoalCount?: number;
}

export type CodexWatchAutoRoomPolicy = 'subagents' | 'all';

export interface CodexWatcherStatus {
  mode: 'auto' | 'disabled';
  autoRoomPolicy?: CodexWatchAutoRoomPolicy;
  running: boolean;
  trackedRooms: number;
  trackedWorkers: number;
  lastScanAt: number | null;
  error: string | null;
}

export interface SystemSnapshot {
  activeRoomId?: string;
  rooms?: RoomSummary[];
  codexWatcher?: CodexWatcherStatus;
  latestSequence: number;
  latestEvent?: AgentEvent | null;
  serverTime: number;
  commander: {
    agent: Agent;
    goal: CommanderGoalState;
  };
  agents: Agent[];
  sessions: Session[];
  tasks: Task[];
  queuedTaskCount: number;
  seats: Seat[];
  pendingApprovals: Approval[];
  progressByTaskId: Record<string, ProgressReport>;
  runtimeSettings: RuntimeSettings;
  providerQuotas: ProviderQuotasState;
}

export type DiffFileStatus = 'added' | 'modified' | 'deleted' | 'renamed';

export interface DiffFileSummary {
  path: string;
  status: DiffFileStatus;
  additions: number;
  deletions: number;
  oldPath?: string | null;
}

export interface TaskDiffSummary {
  taskId: string;
  worktreePath: string | null;
  baseRef: string | null;
  files: DiffFileSummary[];
  totalAdditions: number;
  totalDeletions: number;
  generatedAt: number;
}

export interface TaskFileDiff {
  taskId: string;
  path: string;
  status: DiffFileStatus;
  additions: number;
  deletions: number;
  patch: string;
  truncated: boolean;
}

export interface PaginatedEventsResponse {
  items: AgentEvent[];
  nextBeforeSeq: number | null;
  hasMore: boolean;
  totalCount?: number;
}

export type WsServerFrame =
  | { kind: 'snapshot'; data: SystemSnapshot }
  | { kind: 'rooms_update'; rooms: RoomSummary[]; codexWatcher?: CodexWatcherStatus }
  | { kind: 'quota_update'; data: ProviderQuotasState }
  | { kind: 'event'; data: AgentEvent }
  | { kind: 'events_batch'; data: AgentEvent[] }
  | { kind: 'seat_change'; sequence: number; seat: Seat; reason: string; timestamp: number; event?: AgentEvent }
  | { kind: 'queue_change'; sequence: number; queuedTaskCount: number; queuedTaskIds: string[]; timestamp: number; event?: AgentEvent }
  | { kind: 'heartbeat'; serverTime: number; latestSequence: number }
  | { kind: 'error'; code: string; message: string };

export type WsClientFrame =
  | { kind: 'resume'; lastSequence: number }
  | { kind: 'ping'; clientTime: number };

export const WORKER_AVATAR_VARIANTS: readonly AvatarVariant[] = [
  'dragon_violet',
  'dragon_emerald',
  'dragon_sky',
  'dragon_amber',
] as const;

export const API_ERROR_CODES = {
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT',
  FORBIDDEN: 'FORBIDDEN',
  UNAUTHORIZED: 'UNAUTHORIZED',
  APPROVAL_ALREADY_DECIDED: 'APPROVAL_ALREADY_DECIDED',
  TASK_NOT_STEERABLE: 'TASK_NOT_STEERABLE',
  TASK_NOT_INTERRUPTABLE: 'TASK_NOT_INTERRUPTABLE',
  WORKTREE_UNAVAILABLE: 'WORKTREE_UNAVAILABLE',
  RUNTIME_UNAVAILABLE: 'RUNTIME_UNAVAILABLE',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const;

export type ApiErrorCode = (typeof API_ERROR_CODES)[keyof typeof API_ERROR_CODES];

export interface ApiErrorBody {
  code: ApiErrorCode | string;
  message: string;
  details?: unknown;
}

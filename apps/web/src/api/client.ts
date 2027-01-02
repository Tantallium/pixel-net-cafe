import { DEFAULT_ROOM_ID } from '@pixel-net-cafe/shared';
import { useRoomSelection } from '../stores/roomSelection';
import { z } from 'zod';
import type { CodexWatchAutoRoomPolicy, SystemSnapshot, PaginatedEventsResponse } from '@pixel-net-cafe/shared';
import {
  ArchiveSearchSchema, ArchivedRoomDetailSchema, ArchivedRoomSchema, RoomSchema, RoomSummarySchema, CodexWatcherStatusSchema, CodexWatcherPolicyStatusSchema, CreateRoomRequestSchema, AgentSchema, ApprovalDecisionRequestSchema, ApprovalSchema, CommanderCommandRequestSchema,
  CommanderGoalStateSchema, CreateTaskRequestSchema, PaginatedEventsResponseSchema, ProviderQuotasStateSchema,
  RuntimeSettingsSchema, SessionSchema, SteerTaskRequestSchema, SystemSnapshotSchema, TaskDiffSummarySchema,
  TaskEventsQuerySchema, TaskFileDiffSchema, TaskSchema, UpdateCommanderGoalRequestSchema,
  UpdateRuntimeSettingsRequestSchema, UsageSummarySchema,
} from '@pixel-net-cafe/protocol';

const credentialKey = 'pixel-net-cafe-local-access';
export const credentialChanged = 'pixel-net-cafe-credential-changed';
export function accessToken() {
  try { return sessionStorage.getItem(credentialKey) ?? ''; }
  catch { return ''; }
}
export function saveAccessToken(value: string) {
  const token = value.trim();
  if (token === accessToken()) return;
  if (token) sessionStorage.setItem(credentialKey, token);
  else sessionStorage.removeItem(credentialKey);
  window.dispatchEvent(new Event(credentialChanged));
}

const key = encodeURIComponent;
export class ApiRequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

async function request<T>(path: string, schema: z.ZodType<T>, method = 'GET', body?: unknown, roomId?: string, dispatchKey?: string) {
  const token = accessToken();
  const headers = new Headers();
  if (dispatchKey) headers.set('Idempotency-Key',dispatchKey);
  if (token) headers.set('Authorization', 'Bearer ' + token);
  if (body !== undefined) headers.set('Content-Type', 'application/json');
  const selected = useRoomSelection.getState();
  const scoped = !/^\/(rooms|codex-watcher|health|quotas)(?:[/?]|$)/.test(path);
  const scopedRoom = roomId ?? selected.id;
  if (scoped && scopedRoom !== DEFAULT_ROOM_ID) path += (path.includes('?') ? '&' : '?') + 'roomId=' + key(scopedRoom);
  const response = await fetch('/api' + path, {
    method, cache: 'no-store', headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  }).catch(() => { throw new Error('无法连接本地服务'); });
  if (!response.ok) {
    if (response.status === 409) {
      const conflict = await response.json().catch(() => null);
      if (typeof conflict?.message === 'string' && conflict.message.trim()) throw new ApiRequestError(409, conflict.message);
    }
    const errors: Record<number, string> = {
      400: '请检查填写内容',
      401: '本地访问令牌缺失或无效，请在系统设置中更新',
      403: '本地服务拒绝了这项操作',
      404: '本地服务中找不到这条记录',
      409: '记录状态已变化，请刷新后重试',
      503: '本地执行入口暂不可用',
    };
    throw new ApiRequestError(response.status, errors[response.status] ?? '本地服务请求失败，请稍后重试');
  }
  const parsed = schema.safeParse(await response.json().catch(() => null));
  if (scoped && roomId === undefined && useRoomSelection.getState().revision !== selected.revision) throw new Error('房间已切换');
  if (!parsed.success) throw new Error('本地服务返回的数据格式有误');
  return parsed.data;
}

export type EventsQuery = z.input<typeof TaskEventsQuerySchema>;
export type TaskInput = z.input<typeof CreateTaskRequestSchema>;

function events(path: string, query: EventsQuery, roomId?: string) {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(TaskEventsQuerySchema.parse(query))) {
    if (value !== undefined) params.set(name, String(value));
  }
  return request(path + '/events?' + params, PaginatedEventsResponseSchema, 'GET', undefined, roomId)
    .then((page) => page as PaginatedEventsResponse);
}

export const client = {
  rooms: () => request('/rooms', RoomSummarySchema.array()),
  archivedRooms: (search: z.input<typeof ArchiveSearchSchema>) => {
    const params = new URLSearchParams();
    const { provider, q } = ArchiveSearchSchema.parse(search);
    if (provider) params.set('provider', provider);
    if (q) params.set('q', q);
    return request('/rooms/archived' + (params.size ? '?' + params : ''), ArchivedRoomSchema.array());
  },
  archiveDetail: (id: string, goalId?: string) => request('/rooms/' + key(id) + '/archive' +
    (goalId ? '?goalId=' + key(goalId) : ''), ArchivedRoomDetailSchema),
  resumeRoom: (id: string) => request('/rooms/' + key(id) + '/resume', RoomSchema, 'POST', {}),
  setRoomAutoArchive: (id: string, autoArchive: boolean) => request('/rooms/' + key(id), RoomSchema, 'PATCH', { autoArchive }),
  createRoom: (body: z.input<typeof CreateRoomRequestSchema>) =>
    request('/rooms', RoomSchema, 'POST', CreateRoomRequestSchema.parse(body)),
  archiveRoom: (id: string) => request('/rooms/' + key(id), RoomSchema, 'DELETE'),
  scan: () => request('/codex-watcher/scan', CodexWatcherStatusSchema, 'POST', {}),
  updateWatcherPolicy: (autoRoomPolicy: CodexWatchAutoRoomPolicy) =>
    request('/codex-watcher/policy', CodexWatcherPolicyStatusSchema, 'PATCH', { autoRoomPolicy }),
  snapshot: () => request('/snapshot', SystemSnapshotSchema).then(snapshot => snapshot as SystemSnapshot),
  health: () => request('/health', z.object({ status: z.string(), serverVersion: z.string() })),
  quotas: () => request('/quotas', ProviderQuotasStateSchema),
  refreshQuotas: () => request('/quotas/refresh', ProviderQuotasStateSchema, 'POST', {}),
  agents: () => request('/agents', AgentSchema.array()),
  tasks: () => request('/tasks', TaskSchema.array()),
  task: (id: string) => request('/tasks/' + key(id), TaskSchema),
  usage: (scope: 'tasks' | 'sessions', id: string, roomId?: string) =>
    request('/' + scope + '/' + key(id) + '/usage', UsageSummarySchema, 'GET', undefined, roomId),
  agent: (id: string) => request('/agents/' + key(id), AgentSchema),
  sessions: () => request('/sessions', SessionSchema.array()),
  approvals: () => request('/approvals', ApprovalSchema.array()),
  events: (id: string, query: EventsQuery = {}, roomId?: string) => events('/tasks/' + key(id), query, roomId),
  sessionEvents: (id: string, query: EventsQuery = {}, roomId?: string) => events('/sessions/' + key(id), query, roomId),
  diffSummary: (id: string) => request('/tasks/' + key(id) + '/diff/summary', TaskDiffSummarySchema),
  diffFile: (id: string, path: string) => request('/tasks/' + key(id) + '/diff/file?path=' + key(path), TaskFileDiffSchema),
  decide: (id: string, body: z.input<typeof ApprovalDecisionRequestSchema>) =>
    request('/approvals/' + key(id) + '/decision', ApprovalSchema, 'POST', ApprovalDecisionRequestSchema.parse(body)),
  runtime: () => request('/settings/runtime', RuntimeSettingsSchema),
  updateRuntime: (body: z.input<typeof UpdateRuntimeSettingsRequestSchema>) =>
    request('/settings/runtime', RuntimeSettingsSchema, 'PUT', UpdateRuntimeSettingsRequestSchema.parse(body)),
  dispatch: (body: TaskInput, commander = false) => {
    // Older running backends can ignore the header while retaining their strict JSON schema.
    const {idempotencyKey, ...input} = CreateTaskRequestSchema.parse(body);
    return request(commander ? '/commander/dispatch' : '/tasks', TaskSchema, 'POST', input, undefined, idempotencyKey);
  },
  steer: (id: string, instruction: string) =>
    request('/tasks/' + key(id) + '/steer', TaskSchema, 'POST', SteerTaskRequestSchema.parse({ instruction })),
  interrupt: (id: string) => request('/tasks/' + key(id) + '/interrupt', TaskSchema, 'POST', {}),
  retry: (id: string) => request('/tasks/' + key(id) + '/retry', TaskSchema, 'POST', {}),
  goal: (goal: string) =>
    request('/commander/goal', CommanderGoalStateSchema, 'POST', UpdateCommanderGoalRequestSchema.parse({ goal })),
  command: (instruction: string) => request('/commander/command',
    z.object({ response: z.string(), sessionId: z.string() }), 'POST', CommanderCommandRequestSchema.parse({ instruction })),
};

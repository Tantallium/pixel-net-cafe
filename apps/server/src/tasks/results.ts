import type { WaitForTasksRequestSchema } from '@pixel-net-cafe/protocol';
import type { AgentEvent, Task } from '@pixel-net-cafe/shared';
import type { z } from 'zod';
import type { EventEngine } from '../events/index.js';
import { redactText } from '../security/redact.js';
import type { TaskStore } from './store.js';

const labels = { completed: '已完成', failed: '失败', cancelled: '已取消' };
type Finished = Task & { status: keyof typeof labels };
const finished = (task: Task): task is Finished => Object.hasOwn(labels, task.status);
const resultKey = (task:Finished) => 'worker-result:' + task.id + ':' + (task.resultUnconfirmed ? 'unconfirmed' : task.status);
function excerpt(text: string, limit: number) {
  const safe = redactText(text).trim().replace(/\s+/g, ' ');
  return safe.length <= limit ? safe : safe.slice(0, limit - 1) + '…';
}

function evidence(events: EventEngine, task: Finished) {
  const { sqlite } = events.db;
  const files = new Set<string>();
  for (const event of events.getTaskEvents(task.id,{types:['file_change'],limit:4}).items) {
    const change = event.payload as {path?:unknown;changes?:unknown} | null;
    for (const entry of Array.isArray(change?.changes) ? change.changes : [change]) {
      if (typeof entry?.path === 'string' && entry.path.trim()) files.add(excerpt(entry.path,96));
      if (files.size === 4) break;
    }
    if (files.size === 4) break;
  }
  const progress = sqlite.prepare(`select json_extract(blockers,'$[0]') blocker,
    json_extract(next_steps,'$[0]') nextStep from progress_reports where task_id=?`)
    .get(task.id) as {blocker?:string;nextStep?:string} | undefined;
  const test = !task.externalSource && !!sqlite.prepare(`select 1 from events where room_id=? and task_id=?
    and type='tool_end' and source='codex' and json_extract(payload,'$.projectTest')='passed' limit 1`)
    .get(events.room.id,task.id);
  return { ...(files.size && { recentFiles:[...files] }), ...(test && { projectTest:'passed' }),
    ...(progress?.blocker && { reportedBlocker:excerpt(progress.blocker,160) }),
    ...(progress?.nextStep && { reportedNextStep:excerpt(progress.nextStep,160) }) };
}

// Never return a whole task, raw CLI payload, progress history or worktree to a waiting model.
function result(events: EventEngine, task: Finished) {
  const turn = events.db.sqlite.prepare(`select coalesce(json_extract(request,'$.watchTurnId'),
    (select coalesce(json_extract(payload,'$.turnId'),json_extract(raw_payload,'$.turn_id'),
      json_extract(raw_payload,'$.turn.id')) as turn from events where room_id=tasks.room_id and task_id=tasks.id
      and type='status_change' and source='codex' and typeof(turn)='text' order by sequence desc limit 1))
    from tasks where room_id=? and id=?`).pluck().get(events.room.id,task.id);
  const reply = !task.resultUnconfirmed && task.status === 'completed' && events.db.sqlite.prepare(`select json_extract(payload,'$.text')
    from events where room_id=? and task_id=? and source='codex' and type='message'
    and coalesce(json_extract(payload,'$.role'),'assistant')='assistant'
    and json_type(payload,'$.text')='text' order by sequence desc limit 1`)
    .pluck().get(events.room.id, task.id);
  const summary = typeof reply === 'string' ? reply : task.errorMessage;
  const status = task.resultUnconfirmed ? 'unconfirmed' as const : task.status;
  return { taskId:task.id, sessionId:task.sessionId, workerId:task.workerId,
    ...(typeof turn === 'string' && turn.length <= 128 && { turnId:excerpt(turn,128) }),
    title:excerpt(task.title, 120), status, ...evidence(events,task),
    ...(summary && { summary:excerpt(summary, 512) }) };
}

// A backend message belongs to the commander's session, not to the worker's transcript.
// The state change and its receipt commit together, so WS resume also replays the receipt.
export function notifyCommander(events: EventEngine, task: Task) {
  if (!finished(task)) return;
  const receipt = result(events, task);
  const label = receipt.status === 'unconfirmed' ? '结果待确认' : labels[receipt.status];
  events.append({ id:resultKey(task), type:'message',
    payload:{ role:'worker_result', ...receipt,
      text:'工作代理 · ' + receipt.title + ' · ' + label + (receipt.summary ? ' — ' + receipt.summary : '') } });
}

// The same sequence identifies a receipt in a wait, a prompt and the WS replay.
export function resultData(sequence:number, payload:unknown) {
  const {role,text,...receipt} = payload as ReturnType<typeof result> & {role:string;text:string};
  return { ...receipt, sequence };
}

export function waitForTasks(store: TaskStore, events: EventEngine,
  { taskIds, mode, timeoutMs }: z.infer<typeof WaitForTasksRequestSchema>, signal: AbortSignal) {
  signal.throwIfAborted();
  // Check every ID (including any-mode siblings) against this room. The initial read and
  // listener registration run in one synchronous turn; no finish can fall between them.
  const tasks = new Map(taskIds.map(id => [id, store.get(id)]));
  const pending = new Set([...tasks.values()].filter(task => !finished(task)).map(task => task.id));
  const ready = () => !pending.size || (mode === 'any' && pending.size < tasks.size);
  function snapshot(timedOut: boolean) {
    const results = [...tasks.values()].filter(finished).map(task => {
      const saved = events.byKey(resultKey(task));
      // Tasks completed before the upgrade have no persisted receipt.
      return saved ? resultData(saved.sequence,saved.payload) : result(events,task);
    });
    const uncertain = results.filter(row => row.status === 'unconfirmed').map(row => row.taskId);
    return { timedOut, pendingTaskIds:[...pending], ...(uncertain.length && {unconfirmedTaskIds:uncertain}), results };
  }
  if (ready()) return snapshot(false);
  return new Promise<ReturnType<typeof snapshot>>((resolve, reject) => {
    function cleanup() {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      events.listeners.delete(onEvent);
    }
    function abort() { cleanup(); reject(signal.reason); }
    function finish(timedOut: boolean) {
      cleanup();
      try { resolve(snapshot(timedOut)); } catch (error) { reject(error); }
    }
    function onEvent(event: AgentEvent) {
      if (event.type !== 'status_change' || event.source !== 'backend' || !event.taskId || !tasks.has(event.taskId)) return;
      const task = (event.payload as {task?:Task})?.task;
      if (!task || task.id !== event.taskId || !finished(task)) return;
      tasks.set(task.id, task);
      pending.delete(task.id);
      if (ready()) finish(false);
    }
    const timer = setTimeout(() => finish(true), timeoutMs);
    events.listeners.add(onEvent);
    signal.addEventListener('abort', abort, { once:true });
  });
}

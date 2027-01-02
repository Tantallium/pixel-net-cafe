import { useMemo, useRef, useState, type FormEvent } from 'react';
import type { Task } from '@pixel-net-cafe/shared';
import { ApiRequestError, client, type TaskInput } from '../api/client';
import { errorText, useRequest } from '../api/useRequest';
import { recordTask, useConnectionStore, useEntityStore } from '../stores/domain';
import { useRoomSelection } from '../stores/roomSelection';
import { efforts } from './Workbench';
import { taskLabel } from './data';

export function TaskActions({ task }: { task: Task }) {
  const live = useConnectionStore((s) => s.status === 'connected');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const interruptible = ['queued', 'starting', 'running', 'waiting'].includes(task.status);
  const retryable = ['failed', 'cancelled'].includes(task.status);
  if (task.externalSource) return <small className="muted">外部委派 · 请在原启动器中管理</small>;
  if (!interruptible && !retryable) return null;
  const act = async () => {
    setPending(true);
    setError('');
    try { recordTask(await (interruptible ? client.interrupt(task.id) : client.retry(task.id))); }
    catch (error) { setError(errorText(error)); }
    finally { setPending(false); }
  };
  return <div className="task-actions">
    <button type="button" className={'action ' + (interruptible ? 'danger' : '')}
      disabled={!live || pending} onClick={() => void act()}>
      {pending ? '处理中…' : interruptible ? '中断' : '重试'}
    </button>
    {error && <small className="request-error" role="alert">{error}</small>}
  </div>;
}

type DispatchAttempt = { input: string; key: string } | null;

export async function dispatchFromForm(attempt: { current: DispatchAttempt }, roomId: string, input: TaskInput, commander: boolean) {
  const identity = JSON.stringify([roomId, input]);
  if (attempt.current?.input !== identity) attempt.current = { input: identity, key: crypto.randomUUID() };
  try {
    const task = await client.dispatch({ ...input, idempotencyKey: attempt.current.key }, commander);
    attempt.current = null;
    return task;
  } catch (error) {
    if (error instanceof ApiRequestError) attempt.current = null;
    throw error;
  }
}

export function TaskForm({ commander = false, onCreated }: { commander?: boolean; onCreated?: (task: Task) => void }) {
  const defaults = useEntityStore((s) => s.runtimeSettings);
  const live = useConnectionStore((s) => s.status === 'connected');
  const [saving, setSaving] = useState(false);
  const attempt = useRef<DispatchAttempt>(null);
  const roomId = useRoomSelection((s) => s.id);
  const [receipt, setReceipt] = useState<{ roomId: string; taskId: string } | null>(null);
  const [error, setError] = useState('');
  const taskId = receipt?.roomId === roomId ? receipt.taskId : undefined;
  const liveTask = useEntityStore((s) => s.tasks.find((task) => task.id === taskId));
  const loadTask = useMemo(() => taskId ? () => client.task(taskId) : null, [taskId]);
  const savedTask = useRequest(live && !liveTask ? loadTask : null, 'history').value;
  const task = liveTask ?? savedTask;
  const result = task ? task.title + ' · ' + taskLabel(task) + (task.archivedAt != null ? ' · 已归档' : '')
    : taskId ? '正在同步任务状态…' : error;
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const read = (key: string) => String(values.get(key) ?? '').trim();
    setSaving(true);
    setReceipt(null);
    setError('');
    try {
      const input = {
        title: read('title'), description: read('description'), priority: Number(read('priority')),
        requestedModel: read('model') || null, requestedReasoningEffort: read('effort') || null,
        mode: read('mode') === 'review' ? 'review' : 'change',
      } as const;
      const task = await dispatchFromForm(attempt, roomId, input, commander);
      recordTask(task);
      form.reset();
      setReceipt({ roomId, taskId: task.id });
      onCreated?.(task);
    } catch (error) { setError(errorText(error)); }
    finally { setSaving(false); }
  };
  return <form className="task-form" onSubmit={(event) => void submit(event)}>
    <label>任务标题<input name="title" required maxLength={200} /></label>
    <label>任务描述<textarea name="description" required rows={3} maxLength={20000} /></label>
    <div className="field-grid">
      <label>优先级<input name="priority" type="number" min="0" max="100" required defaultValue={50} /></label>
      <label>执行模式<select name="mode"><option value="change">可以修改</option><option value="review">只读审查</option></select></label>
      <label>请求模型<input name="model" placeholder={defaults?.defaultWorkerModel || '使用后端默认模型'} /></label>
      <label>推理强度<select name="effort"><option value="">使用后端默认强度</option>
        {Object.entries(efforts).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select></label>
    </div>
    <div className="actions"><button className="action primary" disabled={!live || saving}>{saving ? '派发中…' : '派发任务'}</button>
      {result && <span role="status">{result}</span>}
      {!live && <small className="muted">连接本地服务后可派发。</small>}
    </div>
  </form>;
}

export function taskTree(tasks: Task[]) {
  const ids = new Set(tasks.map((task) => task.id));
  const byParent = new Map<string | null, Task[]>();
  for (const task of tasks) {
    const parent = ids.has(task.parentTaskId ?? '') ? task.parentTaskId : null;
    const siblings = byParent.get(parent) ?? [];
    siblings.push(task);
    byParent.set(parent, siblings);
  }
  return byParent;
}

export function TaskTree({ tasks, render }: { tasks: Task[]; render: (task: Task) => React.ReactNode }) {
  const tree = taskTree(tasks);
  function branch(parent: string | null) {
    const children = tree.get(parent);
    return children?.length ? <ul className="task-tree">{children.map((task) =>
      <li key={task.id}>{render(task)}{branch(task.id)}</li>
    )}</ul> : null;
  }
  return branch(null);
}

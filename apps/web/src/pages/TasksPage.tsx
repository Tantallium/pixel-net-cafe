import { useState } from 'react';
import { ClipboardList, Plus, Timer } from 'lucide-react';
import type { Task, TaskStatus } from '@pixel-net-cafe/shared';
import { useTaskHistory } from '../api/useRequest';
import { useEntityStore } from '../stores/domain';
import { useUiStore } from '../stores/ui';
import { TaskActions, TaskForm, TaskTree } from '../components/TaskControls';
import { taskLabel, timeFormat } from '../components/data';
import { Page } from './Page';

const filters: ['all' | 'unconfirmed' | TaskStatus, string][] = [
  ['all', '全部'], ['running', '运行中'], ['queued', '排队中'], ['waiting', '等待审批'],
  ['completed', '已完成'], ['failed', '失败'], ['cancelled', '已取消'], ['unconfirmed','待确认'],
];

export function TasksPage() {
  const queueOrder = useEntityStore((s) => s.queuedTaskIds);
  const request = useTaskHistory();
  const scope = useUiStore((s) => s.taskScope);
  const hasSnapshot = useEntityStore((s) => s.hasSnapshot);
  const queueKnown = hasSnapshot || request.ready;
  const [creating, setCreating] = useState(false);
  const all = request.tasks.filter(task => task.archivedAt == null);
  const queue = all.filter((task) => task.status === 'queued').sort((a, b) => {
    const aIndex = queueOrder?.indexOf(a.id) ?? -1;
    const bIndex = queueOrder?.indexOf(b.id) ?? -1;
    if (aIndex >= 0 && bIndex >= 0) return aIndex - bIndex;
    return b.priority - a.priority || a.createdAt - b.createdAt;
  });
  const normal = all.filter((task) => task.status !== 'queued' && (scope === 'all' || (task.resultUnconfirmed ? scope === 'unconfirmed' : task.status === scope) ||
    (scope === 'running' && task.status === 'starting'))).sort((a, b) => b.createdAt - a.createdAt);
  return <Page title="任务中心" icon={ClipboardList} actions={<button className="action primary" aria-expanded={creating}
    onClick={() => setCreating(!creating)}><Plus size={16} />{creating ? '收起派发表单' : '新建任务'}</button>}>
    {creating && <section className="management-section"><h2>派发任务</h2><TaskForm /></section>}
    <div className="view-tabs" aria-label="任务状态筛选">
      {filters.map(([state, label]) => <button key={state} aria-pressed={scope === state} onClick={() => useUiStore.setState({ taskScope: state })}>{label}</button>)}
    </div>
    {request.error && <p className="request-error" role="alert">{request.error} <button className="action" onClick={request.reload}>重试读取</button></p>}
    {(scope === 'queued' || scope === 'all') && <section className="queue-section">
      <header><Timer size={18} /><div><h2>排队队列</h2><small>排队中 · 未占席位</small></div><span className="count-badge">{queueKnown ? queue.length : '—'}</span></header>
      {queue.length ? <ol>{queue.map((task) => <li key={task.id}><TaskRow task={task} queued /></li>)}</ol> :
        queueKnown && <p className="empty">暂无排队任务。</p>}
    </section>}
    {scope !== 'queued' && <section className="management-section tasks-section"><h2>任务层级</h2>
      {normal.length ? <TaskTree tasks={normal} render={(task) => <TaskRow task={task} />} /> :
        (request.loading || request.ready) && <p className="empty">{request.loading ? '正在读取任务…' : '暂无匹配的任务。'}</p>}
    </section>}
  </Page>;
}

function TaskRow({ task, queued = false }: { task: Task; queued?: boolean }) {
  const seat = useEntityStore((s) => s.seats.find((item) => item.taskId === task.id && item.status !== 'releasing'));
  return <article className="entity-row task-row">
    <div><strong>{task.title}</strong><p>{task.description}</p><small>{queued ? '优先级 ' + task.priority : seat ? '席位 #' + (seat.slotIndex + 1) : timeFormat.format(task.createdAt)}</small></div>
    <span className={'state ' + task.status}>{taskLabel(task)}</span>
    <TaskActions task={task} />
    <button className="action" type="button" onClick={() => useUiStore.getState().selectTask(task.id)}>打开工作台</button>
  </article>;
}

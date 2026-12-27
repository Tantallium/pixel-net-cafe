import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Check, ChevronDown, ChevronRight, CircleAlert, Columns2, Send, SquareTerminal } from 'lucide-react';
import { ModelMetadataSchema, ProgressReportSchema } from '@pixel-net-cafe/protocol';
import type { ModelMetadata, ProgressReport, Task } from '@pixel-net-cafe/shared';
import { client } from '../../api/client';
import { errorText, useRequest, useTaskHistory } from '../../api/useRequest';
import { isTerminalTask, useConnectionStore, useEntityStore, useEventStore } from '../../stores/domain';
import { useUiStore, workerTabs as tabs } from '../../stores/ui';
import { TaskActions } from '../TaskControls';
import { Avatar, ModelLine } from '../Workbench';
import { dateTime, taskLabel, timeFormat } from '../data';
import { DiffPanel } from './DiffPanel';
import { Timeline } from './Timeline';
import { UsageDetails } from './UsageDetails';
import { ToolsPanel } from './ToolsPanel';
import { eventPayload, noEvents } from './events';

const emptyModel: ModelMetadata = {
  requestedModel: null, actualModel: null, requestedReasoningEffort: null, actualReasoningEffort: null,
  lastVerifiedAt: null, verification: 'unknown',
};

function ProgressCard({ report }: { report?: ProgressReport }) {
  const [open, setOpen] = useState(true);
  const groups = report ? [
    ['阻塞原因', report.blockers, 'blocked'], ['正在处理', report.inProgress, 'working'],
    ['已完成', report.completed, 'done'], ['下一步计划', report.nextSteps, 'next'],
  ] as const : [];
  return <section className="work-card progress-card">
    <button type="button" className="progress-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
      {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}<h3>进度汇报</h3>
      {!open && report?.blockers.length ? <span className="state waiting">{report.blockers.length} 项阻塞</span> : null}
      {report && <time>{timeFormat.format(report.updatedAt)} 更新</time>}
    </button>
    {open && <div className="progress-body">
      {report ? <>
        {groups[0][1].length > 0 && <div className="progress-step blocked"><b>阻塞原因</b><ul>{groups[0][1].map((value, i) =>
          <li key={i}><CircleAlert size={14} />{value}</li>)}</ul></div>}
        <p className="current-goal"><small>当前目标</small><strong>{report.currentGoal || '待汇报'}</strong></p>
        <div className="progress-list">{groups.slice(1).map(([label, values, kind]) =>
          <div className={'progress-step ' + kind} key={kind}><b>{label}</b>{values.length ? <ul>{values.map((value, i) =>
            <li key={i}>{kind === 'done' ? <Check size={14} /> : <ChevronRight size={14} />}{value}</li>
          )}</ul> : <p className="muted">暂无</p>}</div>)}</div>
      </> : <p className="muted">当前还没有进度汇报。</p>}
    </div>}
  </section>;
}

function SteerBar({ task, readOnly }: { task: Task; readOnly: boolean }) {
  const connected = useConnectionStore((s) => s.status === 'connected');
  const [instruction, setInstruction] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState('');
  const reason = readOnly ? '会话历史为只读。' : task.status !== 'running'
    ? '任务' + taskLabel(task) + '，当前无法接收追加指令。' : !connected ? '连接本地服务后可发送追加指令。' : '';
  const send = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (reason || busy || !instruction.trim()) return;
    setBusy(true);
    setResult('');
    try { await client.steer(task.id, instruction.trim()); setInstruction(''); setResult('追加指令已进入任务队列。'); }
    catch (error) { setResult(errorText(error)); }
    finally { setBusy(false); }
  };
  return <form className="steer-bar" onSubmit={(event) => void send(event)}>
    <label htmlFor="steer-instruction">追加指令</label>
    <div className="actions"><textarea id="steer-instruction" rows={1} placeholder="给当前任务追加说明…" maxLength={10000}
      disabled={!!reason || busy} value={instruction} onChange={(e) => setInstruction(e.target.value)} />
      <button className="action primary" disabled={!!reason || !instruction.trim() || busy}><Send size={15} />{busy ? '发送中…' : '发送'}</button>
    </div>
    {(reason || result) && <small role="status">{reason || result}</small>}
  </form>;
}

function RelatedTasks({ task }: { task: Task }) {
  const request = useTaskHistory(!!task.sessionId);
  const tasks = request.tasks.filter((item) => item.sessionId === task.sessionId)
    .sort((a, b) => b.createdAt - a.createdAt);
  return <div className="work-scroll">
    {task.sessionId ? <>
      <p className="session-id">会话编号 <code>{task.sessionId}</code></p>
      {request.error && <p className="request-error" role="alert">{request.error} <button className="action" onClick={request.reload}>重试读取</button></p>}
      {tasks.map((item) => <article key={item.id} className="entity-row">
        <div><strong>{item.title}</strong><p>{dateTime.format(item.createdAt)} · {taskLabel(item)}</p></div>
        {item.id === task.id ? <span className="state">当前查看</span> : <button className="action"
          onClick={() => useUiStore.getState().selectTask(item.id, true)}>只读查看</button>}
      </article>)}
    </> : <p className="empty">任务尚未关联会话。</p>}
  </div>;
}

export function WorkerWorkbench({ taskId, readOnly }: { taskId: string; readOnly: boolean }) {
  const liveTask = useEntityStore((s) => s.tasks.find((item) => item.id === taskId));
  const seat = useEntityStore((s) => s.seats.find((item) => item.taskId === taskId &&
    (item.status === 'allocated' || item.status === 'active')));
  const readTask = useCallback(() => client.task(taskId), [taskId]);
  const taskRequest = useRequest(liveTask ? null : readTask);
  const task = liveTask ?? taskRequest.value;
  const workerId = task?.workerId;
  const foundAgent = useEntityStore((s) => s.agents.find((item) => item.id === workerId));
  const readAgent = useCallback(() => client.agent(workerId!), [workerId]);
  const agentRequest = useRequest(workerId && !foundAgent ? readAgent : null);
  const agent = foundAgent ?? agentRequest.value;
  const snapshotReport = useEntityStore((s) => s.progressByTaskId[taskId]);
  const pending = useEntityStore((s) => s.pendingApprovals.some((item) => item.taskId === taskId));
  const events = useEventStore((s) => s.byTask[taskId] ?? noEvents);
  const tab = useUiStore((s) => s.workbenchTab ?? tabs[0]);
  const setTab = (workbenchTab: typeof tabs[number]) => useUiStore.setState({ workbenchTab });
  const [columns, setColumns] = useState(false);
  const [wide, setWide] = useState(() => matchMedia('(min-width: 1600px)').matches);
  const parallel = wide && columns;
  useEffect(() => {
    const query = matchMedia('(min-width: 1600px)');
    const update = () => setWide(query.matches);
    query.addEventListener('change', update);
    update();
    return () => query.removeEventListener('change', update);
  }, []);
  const active = !readOnly && !!seat;
  const readFacts = useCallback(() => client.events(taskId, { limit: 100, types: 'progress,model_change' }), [taskId]);
  const facts = useRequest(task && !active ? readFacts : null).value;
  let report = snapshotReport;
  let model = active ? agent?.modelMetadata : undefined;
  for (const event of [...(facts?.items ?? []), ...events].sort((a, b) => b.sequence - a.sequence)) {
    if (!report && event.type === 'progress') {
      const payload = eventPayload(event.payload);
      const parsed = ProgressReportSchema.safeParse(payload.progress ?? payload.report ?? payload);
      if (parsed.success) report = parsed.data;
    }
    if (!model && event.type === 'model_change') {
      const payload = eventPayload(event.payload);
      const parsed = ModelMetadataSchema.safeParse(payload.modelMetadata ?? payload);
      if (parsed.success) model = parsed.data;
    }
    if (report && model) break;
  }
  if (!task) return <p className="work-scroll request-error" role="status">{taskRequest.error || '正在读取任务…'}
    {taskRequest.error && <button className="action" onClick={taskRequest.reload}>重试读取</button>}</p>;
  const binding = active ? '席位 #' + (seat.slotIndex + 1) : task.status === 'queued' ? '排队中 · 未占席位'
    : readOnly && seat ? '历史只读' : isTerminalTask(task) ? '席位已释放' : '运行中 · 等待空位';
  return <>
    <header className="work-identity">
      {agent && <Avatar variant={agent.avatarVariant} />}
      <div className="identity-text"><h2>{agent?.name ?? task.title}</h2>
        <p>{binding} <span className={'state ' + task.status}>{taskLabel(task)}</span></p></div>
      <div className="identity-actions">
        {pending && !readOnly && <button className="action warning" onClick={() => useUiStore.getState().navigate('approvals')}>去审批</button>}
        {(!readOnly || task.externalSource) && <TaskActions task={task} />}
      </div>
    </header>
    <div className="work-model">
      <ModelLine model={model ?? emptyModel} full observed={task.externalSource === 'codex-watch'} />
      <UsageDetails key={taskId} scope="tasks" id={taskId} live={events} />
    </div>
    <div className="task-context"><strong>{task.title}</strong>
      <small>会话编号 <code>{task.sessionId ?? '待分配'}</code></small><small>任务编号 <code>{task.id}</code></small>
    </div>
    {task.errorMessage && <p className="work-task-error request-error">{task.errorMessage}</p>}
    <ProgressCard report={report} />
    <div className="work-tabs" aria-label="工位工作台栏目">
      {tabs.map((label) => <button key={label} type="button" aria-pressed={!parallel && tab === label} onClick={() => {
        setColumns(false); setTab(label);
      }}>{label}</button>)}
      <button className="wide-columns" type="button" aria-pressed={columns} onClick={() => {
        if (!columns) setTab('实时活动');
        setColumns(!columns);
      }}><Columns2 size={15} /> 并排查看</button>
    </div>
    <div className={'work-panels ' + (parallel ? 'work-columns' : '')}>
      {(tab === '实时活动' || parallel) && <Timeline scope={{ taskId }} live={events} />}
      {(tab === '文件改动' || parallel) && <DiffPanel taskId={taskId} />}
      {tab === '终端与工具' && <ToolsPanel taskId={taskId} live={events} />}
      {tab === '会话历史' && <RelatedTasks task={task} />}
    </div>
    {!task.externalSource && <SteerBar task={task} readOnly={readOnly} />}
  </>;
}

export function NoTask({ slot }: { slot?: number }) {
  return <div className="work-empty"><SquareTerminal size={27} /><h2>{slot === undefined ? '工位工作台' : '席位 #' + (slot + 1)}</h2>
    <p>暂无关联任务。</p></div>;
}

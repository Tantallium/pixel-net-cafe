import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ChevronRight, Send, Sparkles } from 'lucide-react';
import { client } from '../../api/client';
import { errorText, useTaskHistory } from '../../api/useRequest';
import { isCommanderGoalComplete, isTerminalTask, useConnectionStore, useEntityStore, useEventStore } from '../../stores/domain';
import { commanderTabs as tabs, useUiStore } from '../../stores/ui';
import { ApprovalCard } from '../ApprovalQueue';
import { QuotaLowBanner } from '../QuotaStatus';
import { TaskForm, TaskTree } from '../TaskControls';
import { Avatar, GoalProgress, ModelLine } from '../Workbench';
import { agentStatus, dateTime, taskLabel } from '../data';
import { noEvents } from './events';
import { Timeline } from './Timeline';
import { UsageDetails } from './UsageDetails';

export function CommanderWorkbench() {
  const commander = useEntityStore((s) => s.commander);
  const complete = useEntityStore(isCommanderGoalComplete);
  const seats = useEntityStore((s) => s.seats);
  const agents = useEntityStore((s) => s.agents);
  const liveTasks = useEntityStore((s) => s.tasks);
  const { tasks } = useTaskHistory();
  const approvals = useEntityStore((s) => s.pendingApprovals);
  const connected = useConnectionStore((s) => s.status === 'connected');
  const sessionId = commander?.agent.currentSessionId;
  const live = useEventStore((s) => sessionId ? s.unassignedBySession[sessionId] ?? noEvents : noEvents);
  const tab = useUiStore((s) => s.workbenchTab ?? tabs[0]);
  const setTab = (workbenchTab: typeof tabs[number]) => useUiStore.setState((s) =>
    s.selected === 'commander' ? { workbenchTab } : s);
  const [action, setAction] = useState<'command' | 'goal' | 'dispatch'>('command');
  const [instruction, setInstruction] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [reply, setReply] = useState('');
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const goal = commander?.goal;
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const input = instruction.trim();
    if (!input || !connected || busy) return;
    setBusy(true); setMessage('');
    try {
      if (action === 'goal') {
        await client.goal(input);
        setMessage('目标已更新');
      } else {
        const answer = await client.command(input);
        setReply(answer.response);
        if (mounted.current) setTab('对话与汇总');
        setMessage('店长已回复');
      }
      setInstruction('');
    } catch (error) { setMessage(errorText(error)); }
    finally { setBusy(false); }
  };
  const assigned = seats.filter((seat) => seat.status === 'active' || seat.status === 'allocated');
  const activeWorkers = agents.filter((agent) => agent.role === 'worker').map((agent) => {
    const seat = assigned.find((item) => item.agentId === agent.id);
    const currentTask = liveTasks.find((task) => task.id === (seat?.taskId ?? agent.currentTaskId) && !isTerminalTask(task));
    return { agent, seat, currentTask };
  }).filter(({ seat, currentTask }) => seat || currentTask)
    .sort((a, b) => (a.seat?.slotIndex ?? Infinity) - (b.seat?.slotIndex ?? Infinity));
  const commanderTasks = tasks.filter((task) => task.commanderId === commander?.agent.id);
  if (!commander) return <p className="work-scroll muted">等待店长数据同步。</p>;
  return <>
    <header className="work-identity"><Avatar variant={commander.agent.avatarVariant} />
      <div className="identity-text"><h2>{commander?.agent.name ?? '店长'}</h2><p>调度与总进度{commander && ' · ' + agentStatus[commander.agent.status]}</p></div>
    </header>
    <div className="work-model">
      <ModelLine model={commander.agent.modelMetadata} full observed={commander.agent.provider === 'codex'} />
      {sessionId && <UsageDetails key={sessionId} scope="sessions" id={sessionId} live={live} />}
    </div>
    <section className="work-card commander-goal">
      <div className="commander-goal-title"><Sparkles size={18} /><div><small>{complete ? '最近完成' : '当前目标'}</small><h3>{goal?.currentGoal || '待下达'}</h3></div></div>
      {goal && <GoalProgress current={goal.completedSubtasks} total={goal.totalSubtasks} complete={complete} />}
    </section>
    <QuotaLowBanner />
    <div className="commander-controls">
      <div className="command-modes" aria-label="店长操作">
        <button type="button" className="filter-pill" aria-pressed={action === 'command'} disabled={busy}
          onClick={() => { setMessage(''); setInstruction(''); setAction('command'); }}>向店长下指令</button>
        <button type="button" className="filter-pill" aria-pressed={action === 'goal'} disabled={busy}
          onClick={() => { setMessage(''); setInstruction(goal?.currentGoal ?? ''); setAction('goal'); }}>修改目标</button>
        <button type="button" className="filter-pill" aria-pressed={action === 'dispatch'} disabled={busy}
          onClick={() => { setMessage(''); setAction('dispatch'); }}>直接派发任务</button>
      </div>
      {action === 'dispatch' ? <div className="dispatch-editor"><TaskForm commander /></div> :
        <form className="actions" onSubmit={(event) => void submit(event)}>
          <input aria-label={action === 'goal' ? '新目标' : '给店长的指令'} maxLength={action === 'goal' ? 500 : 10000}
            placeholder={action === 'goal' ? '填写新的网吧目标' : '输入调度指令或请求汇总…'} disabled={busy}
            value={instruction} onChange={(e) => setInstruction(e.target.value)} />
          <button className="action primary" disabled={!connected || busy || !instruction.trim()}><Send size={14} />
            {busy ? '处理中…' : action === 'goal' ? '保存目标' : '发送指令'}
          </button>
        </form>}
      {message && <small className="command-result" role="status">{message}</small>}
    </div>
    <div className="work-tabs" aria-label="店长工作台栏目">{tabs.map((label) =>
      <button key={label} aria-pressed={tab === label} type="button" onClick={() => setTab(label)}>{label}
        {label === '待审批请求' && approvals.length > 0 && <span className="tab-count">{approvals.length}</span>}
      </button>)}</div>
    <div className="work-panels">
      {tab === '调度总览' && <div className="work-scroll commander-dispatch">
        <h3 className="section-label">在席工位 <span>{assigned.length}</span></h3>
        {activeWorkers.length ? <div className="worker-grid">{activeWorkers.map(({ agent, seat, currentTask }) =>
          <button className="worker-card" key={agent.id} disabled={!currentTask}
            onClick={() => currentTask && useUiStore.getState().selectTask(currentTask.id)}>
            <Avatar variant={agent.avatarVariant} />
            <span><strong>{agent.name} <small>{seat ? '席位 #' + (seat.slotIndex + 1) : '未占席位'}</small></strong>
              <small>{currentTask?.title ?? '等待分配任务'}</small></span>
            <span className={'state ' + agent.status}>{agentStatus[agent.status]}</span>
          </button>
        )}</div> : <p className="empty">当前无在席工位。</p>}
        <h3 className="section-label">任务层级</h3>
        <TaskTree tasks={commanderTasks} render={(task) => <button className="activity-row commander-task"
          onClick={() => useUiStore.getState().selectTask(task.id)}>
          <strong>{task.title}</strong><span className={'state ' + task.status}>{taskLabel(task)}</span><ChevronRight size={15} />
        </button>} />
        {!commanderTasks.length && <p className="empty">暂无调度任务。</p>}
      </div>}
      {tab === '对话与汇总' && <div className="commander-dialogue">
        {reply && !live.some((event) => (event.payload as { text?: string } | null)?.text === reply) && <p className="dialogue-reply">{reply}</p>}
        {sessionId ? <Timeline key={sessionId} scope={{ sessionId }} live={live} conversation={commander.agent.provider !== 'codex'} /> : <p className="empty">暂无店长对话。</p>}
      </div>}
      {tab === '待审批请求' && <div className="work-scroll commander-approvals">
        {approvals.map((approval) => <ApprovalCard key={approval.id} approval={approval} />)}
        {!approvals.length && <p className="empty">暂无待审批请求。</p>}
      </div>}
      {tab === '历史目标' && <div className="work-scroll">
        {goal?.history.length ? <ol className="goal-history">{[...goal.history].sort((a, b) => b.updatedAt - a.updatedAt).map((entry) =>
          <li key={entry.id}><time>{dateTime.format(entry.updatedAt)}</time><strong>{entry.goal}</strong></li>
        )}</ol> : <p className="empty">暂无历史目标。</p>}
      </div>}
    </div>
  </>;
}

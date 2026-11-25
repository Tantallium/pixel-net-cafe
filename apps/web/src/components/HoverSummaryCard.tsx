import { ArrowUpRight } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { isCommanderGoalComplete, useEntityStore } from '../stores/domain';
import { useUiStore } from '../stores/ui';
import { Avatar, GoalProgress, ModelLine } from './Workbench';
import { agentStatus, elapsed, summarize, taskStatus, useDetails } from './data';

type Anchor = NonNullable<ReturnType<typeof useUiStore.getState>['hover']>;

export function HoverSummaryCard() {
  const anchor = useUiStore((s) => s.hover);
  const [shown, setShown] = useState<Anchor | null>(null);
  const [visible, setVisible] = useState(false);
  const [pinned, setPinned] = useState(false);
  useEffect(() => {
    if (anchor) {
      setShown(anchor);
      const timer = setTimeout(() => setVisible(true), 30);
      return () => clearTimeout(timer);
    }
    if (pinned) return;
    const timer = setTimeout(() => setVisible(false), 80);
    return () => clearTimeout(timer);
  }, [anchor, pinned]);
  useEffect(() => {
    if (visible || anchor || pinned) return;
    const timer = setTimeout(() => setShown(null), 120);
    return () => clearTimeout(timer);
  }, [visible, anchor, pinned]);
  return shown && <Card anchor={shown} visible={visible} hold={setPinned} />;
}

function Card({ anchor, hold, visible }: { anchor: Anchor; hold: (v: boolean) => void; visible: boolean }) {
  const { target, x, y } = anchor;
  const { agent, task, report, events, pending, seat } = useDetails(target);
  const commander = useEntityStore((s) => s.commander);
  const complete = useEntityStore(isCommanderGoalComplete);
  const active = useEntityStore((s) => s.tasks.filter((t) =>
    t.status === 'starting' || t.status === 'running' || t.status === 'waiting').length);
  const queued = useEntityStore((s) => s.queuedTaskCount);
  const approvals = useEntityStore((s) => s.pendingApprovals.length);
  const ref = useRef<HTMLElement>(null);
  const [position, setPosition] = useState({ left: 0, top: 0 });
  useLayoutEffect(() => {
    const card = ref.current!;
    const place = () => {
      const { offsetWidth: width, offsetHeight: height } = card;
      const clear = 35;
      const left = x + width + clear > innerWidth ? x - width - clear : x + clear;
      const top = y + height > innerHeight - 38 ? y - height + 8 : y - 20;
      setPosition({ left: Math.max(8, Math.min(left, innerWidth - width - 8)),
        top: Math.max(54, Math.min(top, innerHeight - height - 36)) });
    };
    const observer = new ResizeObserver(place);
    observer.observe(card);
    window.addEventListener('resize', place);
    place();
    return () => { observer.disconnect(); window.removeEventListener('resize', place); };
  }, [x, y]);
  const mine = target === 'commander';
  const free = !mine && (!seat || seat.status === 'free');
  const latest = events.at(-1);
  const activate = (action: () => void) => { hold(false); action(); };
  return <section ref={ref} className={'hover-card ' + (visible ? 'visible' : '') + (free ? ' hover-free' : '')}
    style={position} onPointerEnter={() => hold(true)} onPointerLeave={() => hold(false)} aria-hidden={!visible}>
    {free ? <><b>空闲席位槽</b><small>席位 #{target + 1}</small></> : <>
      <div className="hover-identity">
        <Avatar variant={agent?.avatarVariant ?? (mine ? commander?.agent.avatarVariant : undefined)} />
        <div><strong>{agent?.name ?? (mine ? '店长' : '工位')}</strong>
          <p>{mine ? '店长' : '席位 #' + (target + 1)}{agent ? ' · ' + agentStatus[agent.status] : ''}</p></div>
        {agent && <i className={'live-dot ' + agent.status} />}
      </div>
      {agent && <ModelLine model={agent.modelMetadata} />}
      {mine ? <div className="hover-body"><small>{complete ? '最近完成' : '当前目标'}</small><b>{commander?.goal.currentGoal || '待下达'}</b>
        {commander && <GoalProgress current={commander.goal.completedSubtasks} total={commander.goal.totalSubtasks} complete={complete} />}
        <small>运行 {active} / 排队 {queued} / 待审批 {approvals}</small>
      </div> : <div className="hover-body">
        {report?.blockers[0] && <p className="blocker">阻塞 · {report.blockers[0]}</p>}
        {task && <><b>{task.title}</b><small>{taskStatus[task.status]}{task.startedAt ? ' · ' + elapsed((task.completedAt ?? Date.now()) - task.startedAt) : ''}</small></>}
        {report && <><p><small>目标</small> {report.currentGoal}</p><p><small>进行中</small> {report.inProgress[0] ?? '待汇报'}</p></>}
        {latest && <p><small>最近动态</small> {summarize(latest)}</p>}
      </div>}
      <footer><button onClick={() => activate(() => useUiStore.getState().select(target))}>
        {mine ? '点击打开店长工作台' : '点击打开工作台'} <ArrowUpRight size={15} /></button>
        {pending && <button className="warning" onClick={() => activate(() => useUiStore.getState().navigate('approvals'))}>去审批</button>}
      </footer>
    </>}
  </section>;
}

import { RoomBar } from './RoomBar';
import { Activity, ClipboardList, Coffee, History, Monitor, Moon, Settings2, ShieldCheck, Sun, Sunset } from 'lucide-react';
import { useConnectionStore, useEntityStore, useEventStore } from '../stores/domain';
import { useUiStore, type Route, type ThemeMode } from '../stores/ui';
import { themeLabels } from '../themes/time';
import { summarize, timeFormat } from './data';
import { QuotaTrigger } from './QuotaStatus';

export const links = [
  { route: 'overview', label: '网吧总览', icon: Coffee },
  { route: 'tasks', label: '任务中心', icon: ClipboardList },
  { route: 'history', label: '历史记录', icon: History },
  { route: 'approvals', label: '审批中心', icon: ShieldCheck },
  { route: 'settings', label: '系统设置', icon: Settings2 },
] as const;

const scopes = [
  ['day', Sun], ['dusk', Sunset], ['night', Moon], ['auto', null],
] as const;

export function ThemePicker() {
  const mode = useUiStore((s) => s.themeMode);
  return <div className="theme-picker" aria-label="昼夜主题">
    {scopes.map(([key, Icon]) => <button key={key} type="button" title={themeLabels[key]}
      aria-pressed={mode === key} onClick={() => useUiStore.setState({ themeMode: key })}>
      {Icon && <Icon size={14} />}<span>{themeLabels[key]}</span>
    </button>)}
  </div>;
}
export function cycleTheme() {
  const modes: ThemeMode[] = ['auto', 'day', 'dusk', 'night'];
  useUiStore.setState((s) => ({ themeMode: modes[(modes.indexOf(s.themeMode) + 1) % 4] }));
}

export function TopStatusBar({ onDemo, onExitDemo }: { onDemo: () => void; onExitDemo?: () => void }) {
  const status = useConnectionStore((s) => s.status);
  const seatMetric = useEntityStore((s) => s.hasSnapshot && s.runtimeSettings
    ? `${s.seats.filter((seat) => seat.status === 'active' || seat.status === 'allocated').length}/${s.runtimeSettings.maxConcurrency}`
    : '--');
  const hasSnapshot = useEntityStore((s) => s.hasSnapshot);
  const queue = useEntityStore((s) => s.queuedTaskCount);
  const approvals = useEntityStore((s) => s.pendingApprovals.length);
  const { navigate, select } = useUiStore.getState();
  const descriptions = {
    connecting: '正在连接', connected: '本地在线', reconnecting: '正在重新连接本地服务，等待数据同步。',
    offline: '离线', demo: '演示模式（未连接本地后端）',
  };
  return <header className="top-status">
    <div className="topbar">
      <button className="brand" onClick={() => select('commander')} title="打开店长工作台">
        <span className="brand-icon" aria-hidden="true"><Coffee size={16} strokeWidth={2.2} /></span><b>PIXEL NET CAFE</b>
      </button>
      {status !== 'reconnecting' && <div className={'connection ' + status} role="status" title={descriptions[status]}><i />
        <span>{status === 'demo' ? '演示模式' : descriptions[status]}</span>
      </div>}
      {status === 'demo' && onExitDemo && <button type="button" className="demo-link demo-exit" onClick={onExitDemo}>退出演示</button>}
      <div className="status-group">
        <QuotaTrigger />
        <span className="metric metric-seats"><Monitor size={14} /><span>活跃席位</span><b>{seatMetric}</b></span>
        <button className="metric metric-queue" onClick={() => navigate('tasks', 'queued')}><span>排队</span><b>{hasSnapshot ? queue : '—'}</b></button>
        <button className={'metric approval ' + (approvals ? 'is-pending' : '')} onClick={() => navigate('approvals')}>
          <ShieldCheck size={14} /><span>待审批</span><b>{hasSnapshot ? approvals : '—'}</b>
        </button>
      </div>
      <ThemePicker />
      {(status === 'offline' || status === 'reconnecting') && <button type="button" className="demo-link" onClick={onDemo}>进入演示预览</button>}
    </div>
    {(status === 'offline' || status === 'reconnecting') && <div className="connection reconnecting connection-banner" role="status"><i />
      <span>{status === 'offline' ? '未连接本地服务，请检查 PIXEL NET CAFE 启动器。' : descriptions.reconnecting}</span>
    </div>}
    <RoomBar />
  </header>;
}

export function LeftNavRail() {
  const route = useUiStore((s) => s.route);
  const navigate = useUiStore((s) => s.navigate);
  return <nav className="nav-rail" aria-label="主导航">
    {links.map(({ route: key, label, icon: Icon }) => <button key={key}
      title={label} aria-label={label}
      aria-current={route === key ? 'page' : undefined} onClick={() => navigate(key as Route)}>
      <Icon size={19} strokeWidth={1.8} /><span>{label}</span>
    </button>)}
  </nav>;
}

export function BottomEventTicker() {
  const event = useEventStore((s) => s.latest);
  const hasSnapshot = useEntityStore((s) => s.hasSnapshot);
  const demo = useConnectionStore((s) => s.status === 'demo');
  const agent = useEntityStore((s) => s.agents.find((a) => a.id === event?.agentId)?.name);
  return <footer className="ticker" aria-label="最新动态">
    <Activity size={15} /><b>{demo ? '演示动态' : '最新动态'}</b>
    {event ? <><time>{timeFormat.format(event.timestamp)}</time>
      {agent && <strong>{agent}</strong>}<span>{summarize(event)}</span></> : <span>{hasSnapshot ? '暂无活动' : '等待同步'}</span>}
  </footer>;
}

import { useMemo, useState } from 'react';
import { FolderClock, Play, Search, X } from 'lucide-react';
import { client } from '../api/client';
import { mergeRecords, preferUpdated, useRequest, useTaskHistory } from '../api/useRequest';
import { useEntityStore, useEventStore } from '../stores/domain';
import { useUiStore } from '../stores/ui';
import { Timeline } from '../components/workbench/Timeline';
import { noEvents } from '../components/workbench/events';
import { dateTime, sessionStatuses, taskLabel } from '../components/data';
import { Page } from './Page';
import { ArchivedRooms } from './ArchivedRooms';

export function HistoryPage() {
  const [view, setView] = useState<'sessions' | 'archives'>('sessions');
  return <Page title="历史记录" icon={FolderClock}>
    <div className="view-tabs history-tabs" aria-label="历史记录视图">
      <button type="button" className="action" aria-pressed={view === 'sessions'} onClick={() => setView('sessions')}>会话记录</button>
      <button type="button" className="action" aria-pressed={view === 'archives'} onClick={() => setView('archives')}>已归档房间</button>
    </div>
    {view === 'sessions' ? <SessionHistory /> : <ArchivedRooms />}
  </Page>;
}

function SessionHistory() {
  const activeSessions = useEntityStore((s) => s.sessions);
  const activeAgents = useEntityStore((s) => s.agents);
  const sessions = useRequest(client.sessions, 'history');
  const agents = useRequest(client.agents);
  const { tasks } = useTaskHistory();
  const [keyword, setKeyword] = useState('');
  const [who, setWho] = useState('');
  const [status, setStatus] = useState('');
  const [selection, setSelection] = useState('');
  const names = new Map(mergeRecords(agents.value, activeAgents).map((agent) => [agent.id, agent.name]));
  const history = sessions.predatesSnapshot ? sessions.value?.filter(session => session.status !== 'active') : sessions.value;
  const all = mergeRecords(history, activeSessions, preferUpdated);
  const selected = all.find((session) => session.id === selection);
  const matches = all.filter((session) => {
    const term = keyword.trim().toLowerCase();
    return (!who || session.agentId === who) && (!status || session.status === status) &&
      [session.title, session.workspacePath, session.id, session.externalSessionId].some((value) => value?.toLowerCase().includes(term));
  }).sort((a, b) => b.updatedAt - a.updatedAt);
  const sessionTasks = selected ? tasks.filter((task) => task.sessionId === selected.id) : [];
  return <>
    <div className="history-filters">
      <label><span><Search size={14} /> 关键词</span><input value={keyword} onChange={(e) => setKeyword(e.target.value)} placeholder="会话名称、编号或工作区" /></label>
      <label>智能体<select value={who} onChange={(e) => setWho(e.target.value)}><option value="">全部智能体</option>
        {[...new Set(all.map((item) => item.agentId))].map((id) => <option value={id} key={id}>{names.get(id) ?? id}</option>)}
      </select></label>
      <label>状态<select value={status} onChange={(e) => setStatus(e.target.value)}><option value="">全部状态</option>
        {Object.entries(sessionStatuses).map(([key, label]) => <option value={key} key={key}>{label}</option>)}
      </select></label>
    </div>
    {sessions.error && <p className="request-error" role="alert">{sessions.error} <button className="action" onClick={sessions.reload}>重试读取</button></p>}
    <div className={'history-layout ' + (selected ? 'has-replay' : '')}>
      <div className="session-list">{matches.map((session) => <button type="button" className="entity-row session-item"
        key={session.id} aria-pressed={selection === session.id} onClick={() => setSelection(session.id)}>
        <div><strong>{session.title}</strong><p>{names.get(session.agentId) ?? session.agentId} · {dateTime.format(session.updatedAt)}</p>
          {session.workspacePath && <small>{session.workspacePath}</small>}</div>
        <span className="state">{sessionStatuses[session.status]}</span><Play size={15} />
      </button>)}
      {!matches.length && (sessions.ready || sessions.loading) && <p className="empty">{sessions.loading ? '正在读取会话…' : '暂无匹配的会话。'}</p>}</div>
      {selected && <section className="session-replay" aria-label="会话回放">
        <header><div><h2>会话回放</h2><strong>{selected.title}</strong><p>只读 · <code>{selected.id}</code></p></div>
          <button type="button" className="icon-action" aria-label="关闭回放" onClick={() => setSelection('')}><X size={18} /></button>
        </header>
        {sessionTasks.length > 0 && <nav className="replay-tasks" aria-label="关联任务">{sessionTasks.map((task) =>
          <button type="button" className="action" key={task.id} onClick={() => useUiStore.getState().selectTask(task.id, true)}>
            {task.title} · {taskLabel(task)}
          </button>)}</nav>}
        <SessionTimeline key={selected.id} sessionId={selected.id} />
      </section>}
    </div>
  </>;
}

function SessionTimeline({ sessionId }: { sessionId: string }) {
  const taskEvents = useEventStore((s) => s.byTask);
  const unassigned = useEventStore((s) => s.unassignedBySession[sessionId] ?? noEvents);
  const tail = useMemo(() => [
    ...unassigned,
    ...Object.values(taskEvents).flatMap((events) => events.filter((event) => event.sessionId === sessionId)),
  ], [taskEvents, unassigned, sessionId]);
  return <Timeline scope={{ sessionId }} live={tail} readOnly />;
}

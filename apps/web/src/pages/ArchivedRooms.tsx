import { Archive, ChevronRight, RotateCcw, Search, X } from 'lucide-react';
import { useCallback, useState } from 'react';
import type { AgentProvider } from '@pixel-net-cafe/shared';
import { client } from '../api/client';
import { errorText, useRequest } from '../api/useRequest';
import { dateTime, taskLabel } from '../components/data';
import { Timeline } from '../components/workbench/Timeline';
import { UsageDetails } from '../components/workbench/UsageDetails';
import { useConnectionStore, useEntityStore } from '../stores/domain';
import { selectRoom, useUiStore } from '../stores/ui';

const providerLabel = { codex: 'GPT', gemini: 'Gemini' };

export function ArchivedRooms() {
  const [keyword, setKeyword] = useState('');
  const [provider, setProvider] = useState<AgentProvider | ''>('');
  const [selection, setSelection] = useState('');
  const activeRoomIds = useEntityStore((state) => state.rooms?.map((room) => room.id + ':' + (room.archivedGoalCount ?? 0)).join('|'));
  const load = useCallback(() => client.archivedRooms({ provider: provider || undefined, q: keyword }), [provider, keyword, activeRoomIds]);
  const rooms = useRequest(load);
  const selected = rooms.value?.find((room) => (room.goal?.id ?? room.id) === selection);
  return <>
    <div className="history-filters archive-filters">
      <label><span><Search size={14} /> 关键词</span><input value={keyword} maxLength={200} onChange={(e) => setKeyword(e.target.value)}
        placeholder="房间名、任务标题或工作区" /></label>
      <label>店长类型<select value={provider} onChange={(e) => setProvider(e.target.value as AgentProvider | '')}>
        <option value="">全部店长</option><option value="codex">GPT</option><option value="gemini">Gemini</option>
      </select></label>
    </div>
    {rooms.error && <p className="request-error" role="alert">{rooms.error} <button className="action" onClick={rooms.reload}>重试读取</button></p>}
    <div className={'history-layout' + (selected ? ' has-replay' : '')}>
      <div className="session-list">{rooms.value?.map((room) => <button type="button" className="entity-row session-item"
        key={room.goal?.id ?? room.id} aria-pressed={selection === (room.goal?.id ?? room.id)} onClick={() => setSelection(room.goal?.id ?? room.id)}>
        <div><strong>{room.goal?.title ?? room.name}</strong><p>{room.goal ? room.name : providerLabel[room.provider]} · {dateTime.format(room.archivedAt ?? room.updatedAt)}</p>
          <small>{room.workspacePath}</small></div>
        <span className="state">{room.taskCount} 项任务</span><ChevronRight size={15} />
      </button>)}
      {!rooms.value?.length && (rooms.loading || rooms.ready) &&
        <p className="empty">{rooms.loading ? '正在读取已归档房间…' : '暂无匹配的已归档房间。'}</p>}</div>
      {selected && <ArchiveDetail key={selection} id={selected.id} goalId={selected.goal?.id} onClose={() => setSelection('')} />}
    </div>
  </>;
}

function ArchiveDetail({ id, goalId, onClose }: { id: string; goalId?: string; onClose: () => void }) {
  const load = useCallback(() => client.archiveDetail(id, goalId), [id, goalId]);
  const detail = useRequest(load);
  const live = useConnectionStore((state) => state.status === 'connected');
  const [taskId, setTaskId] = useState('');
  const [restoring, setRestoring] = useState(false);
  const [error, setError] = useState('');
  const entry = detail.value;
  const replayTaskId = taskId || (goalId && entry?.tasks[0]?.id);
  const missingTask = replayTaskId && !entry?.tasks.some(task => task.id === replayTaskId);
  async function resume() {
    setRestoring(true); setError('');
    try {
      await client.resumeRoom(id);
      selectRoom(id);
      useUiStore.getState().navigate('overview');
    } catch (failure) { setError(errorText(failure)); }
    finally { setRestoring(false); }
  }
  return <section className="session-replay" aria-label="归档房间详情">
    <header><div><h2><Archive size={14} /> {goalId ? '主房间任务回放' : '房间回放'}</h2>{entry && <strong>{entry.goal?.title ?? entry.room.name}</strong>}
      {entry?.room.archiveReason && <p>{entry.room.archiveReason === 'completed' ? '任务完成后自动归档' : '手动归档'}</p>}</div>
    <div className="actions">
      {!goalId && <button type="button" className="action" disabled={!live || restoring} onClick={() => void resume()}>
        <RotateCcw size={14} />{restoring ? '正在恢复…' : '恢复监听'}</button>}
      <button type="button" className="icon-action" aria-label="关闭房间回放" onClick={onClose}><X size={18} /></button>
    </div></header>
    {error && <p className="request-error" role="alert">{error}</p>}
    {detail.error && <p className="request-error" role="alert">{detail.error} <button className="action" onClick={detail.reload}>重试读取</button></p>}
    {detail.loading && <p className="empty">正在读取房间记录…</p>}
    {entry && <>
      {entry.reply && <details className="archive-reply"><summary>店长最后回复</summary><p>{entry.reply}</p></details>}
      <nav className="replay-tasks archive-task-buttons" aria-label="房间任务">
        {!goalId && <button type="button" className="action" aria-pressed={!replayTaskId} onClick={() => setTaskId('')}>店长会话</button>}
        {entry.tasks.map((task) => <button type="button" className="action" key={task.id}
          aria-pressed={replayTaskId === task.id} onClick={() => setTaskId(task.id)}>{task.title} · {taskLabel(task)}</button>)}
      </nav>
      {missingTask && <p role="status">这条回执对应的任务不在当前归档中，请从上方选择其他记录。</p>}
      {!missingTask && (replayTaskId || !goalId) && <UsageDetails key={'usage-' + (replayTaskId || entry.room.commanderSessionId)}
        roomId={id} scope={replayTaskId ? 'tasks' : 'sessions'} id={replayTaskId || entry.room.commanderSessionId} />}
      {!missingTask && (replayTaskId || !goalId) && <Timeline onSelectTask={setTaskId} key={replayTaskId || entry.room.commanderSessionId}
        scope={replayTaskId ? { roomId: id, taskId: replayTaskId } : { roomId: id, sessionId: entry.room.commanderSessionId }} readOnly />}
    </>}
  </section>;
}

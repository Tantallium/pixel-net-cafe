import { useRef, useState, type FormEvent } from 'react';
import { Archive, ArrowLeftRight, Plus, Radio, RefreshCw } from 'lucide-react';
import { DEFAULT_ROOM_ID, type AgentProvider, type CodexWatchAutoRoomPolicy } from '@pixel-net-cafe/shared';
import { client } from '../api/client';
import { updateRoomDirectory, useConnectionStore, useEntityStore } from '../stores/domain';
import { useRoomSelection } from '../stores/roomSelection';
import { selectRoom } from '../stores/ui';

export async function scanRoomDirectory(policy?: CodexWatchAutoRoomPolicy) {
  const { roomsRevision } = useEntityStore.getState();
  const watcher = policy ? await client.updateWatcherPolicy(policy) : await client.scan();
  const rooms = await client.rooms();
  updateRoomDirectory(rooms, watcher, roomsRevision);
}

export function createRoomFromForm(data: FormData) {
  const field = (name: string) => String(data.get(name) ?? '').trim();
  const provider = field('provider') as AgentProvider;
  return client.createRoom({ name: field('name'), provider, model: field('model') || undefined,
    autoArchive: data.has('autoArchive'),
    ...(provider === 'codex' && field('effort') ? { reasoningEffort: field('effort') } : {}),
    workspacePath: field('workspace') || undefined, maxConcurrency: Number(field('capacity')) });
}

export function RoomBar() {
  const rooms = useEntityStore(s => s.rooms);
  const watcher = useEntityStore(s => s.codexWatcher);
  const workspace = useEntityStore(s => s.runtimeSettings?.defaultWorkspace);
  const id = useRoomSelection(s => s.id);
  const status = useConnectionStore(s => s.status);
  const live = status === 'connected', demo = status === 'demo';
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [action, setAction] = useState<'create' | 'archive'>('create');
  const [provider, setProvider] = useState<AgentProvider>('codex');
  const dialog = useRef<HTMLDialogElement>(null);
  if (!rooms?.length) return null;
  const current = rooms.find(room => room.id === id);
  function open(action: 'create' | 'archive') {
    setError(''); setAction(action); dialog.current?.showModal();
  }
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    const form = e.currentTarget;
    setBusy(true); setError('');
    try {
      if (action === 'archive') {
        await client.archiveRoom(id);
        selectRoom(DEFAULT_ROOM_ID);
      } else {
        const room = await createRoomFromForm(new FormData(form));
        selectRoom(room.id);
      }
      form.reset(); setProvider('codex'); dialog.current?.close();
    } catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  }
  async function scan(policy?: CodexWatchAutoRoomPolicy) {
    if (busy) return;
    setBusy(true); setError('');
    try { await scanRoomDirectory(policy); }
    catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  }
  const subagents = watcher?.autoRoomPolicy === 'subagents';
  const policyLabel = subagents ? '仅子母代理' : '全部会话';
  const switchLabel = '切换为' + (subagents ? '全部会话' : '仅子母代理');
  const watchLabel = watcher?.running ? (subagents ? '子母代理监听中' : '全量监听中') : watcher?.mode === 'disabled' ? '监听已关闭' : '监听待机';
  const canScan = live && watcher?.running && !busy;
  const scanLabel = 'GPT ' + watchLabel + (watcher?.running ? '' : '（' + policyLabel + '）') +
    (canScan ? '，立即扫描' : !live && !demo ? '，连接离线' : '');
  return <div className="room-bar">
    <nav className="room-tabs" aria-label="房间切换">{rooms.map(room => <button key={room.id} type="button"
      className="room-tab" aria-pressed={id === room.id} title={room.name} onClick={() => selectRoom(room.id, !demo)}>
      <i className={room.commanderStatus} aria-label={room.commanderStatus} /><small>{room.provider === 'codex' ? 'GPT' : 'Gemini'}</small>
      <strong>{room.name}</strong>{room.autoManaged && <Radio size={13} aria-label="自动监听" />}<small>{room.activeSeats}/{room.maxConcurrency}</small>
    </button>)}</nav>
    {watcher && <button className="room-action" title={watcher.error ? scanLabel + ' · ' + watcher.error : scanLabel}
      aria-label={scanLabel} disabled={!canScan} onClick={() => void scan()}>
      <RefreshCw size={13}/><span>{watcher.error ? '扫描异常' : watchLabel}</span></button>}
    {!demo && watcher?.autoRoomPolicy && <button className="room-action" title={'自动开房当前为' + policyLabel + '，' + switchLabel}
      aria-label={'自动开房' + switchLabel} disabled={!live || busy} onClick={() => void scan(subagents ? 'all' : 'subagents')}>
      <ArrowLeftRight size={13}/><span>{switchLabel}</span></button>}
    {!demo && <button className="room-action" aria-label="开新房间" disabled={!live || busy} onClick={() => open('create')}><Plus size={14}/><span>开新房间</span></button>}
    {!demo && id !== DEFAULT_ROOM_ID && <button className="room-action" aria-label="归档房间" disabled={!live || busy} onClick={() => open('archive')}><Archive size={14}/></button>}
    {error && !dialog.current?.open && <span className="room-error" role="alert">{error}</span>}
    <dialog ref={dialog} className="room-form" aria-label={action === 'create' ? '开新房间' : '归档房间'}>
      <form key={action} onSubmit={e => void submit(e)}>
        <h2>{action === 'create' ? '开新房间' : '归档「' + (current?.name ?? '') + '」'}</h2>
        {action === 'create' ? <>
          <label>老板类型<select name="provider" value={provider} onChange={e => setProvider(e.target.value as AgentProvider)}>
            <option value="codex">GPT / Codex</option><option value="gemini">Gemini</option></select></label>
          <label>房间名<input name="name" required maxLength={200} autoFocus /></label>
          <label>工作区路径<input name="workspace" placeholder={workspace} /></label>
          <label>模型<input name="model" placeholder="使用默认模型" /></label>
          {provider === 'codex' && <label>推理强度<input name="effort" placeholder="使用默认强度" /></label>}
          <label>并发工位<input name="capacity" type="number" min="1" max="32" defaultValue="4" required /></label>
          <label className="room-checkbox"><input name="autoArchive" type="checkbox" defaultChecked />任务完成后自动归档</label>
        </> : <p>归档将结束本房间的网吧任务并释放工位。外部会话继续由原启动器管理。</p>}
        {error && <p className="room-error" role="alert">{error}</p>}
        <footer><button type="button" className="action" onClick={() => dialog.current?.close()}>取消</button>
          <button className="action primary" disabled={busy}>{action === 'create' ? '创建房间' : '归档房间'}</button></footer>
      </form>
    </dialog>
  </div>;
}

import { Activity, KeyRound, Monitor, Settings2 } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { DEFAULT_ROOM_ID, type RuntimeSettings } from '@pixel-net-cafe/shared';
import { accessToken, client, saveAccessToken } from '../api/client';
import { errorText, useRequest } from '../api/useRequest';
import { updateRoomDirectory, useConnectionStore, useEntityStore } from '../stores/domain';
import { useRoomSelection } from '../stores/roomSelection';
import { useUiStore, zoomLevels } from '../stores/ui';
import { ThemePicker } from '../components/Status';
import { QuotaSettingsSection } from '../components/QuotaStatus';
import { efforts } from '../components/Workbench';
import { Page } from './Page';

type RuntimeInput = Omit<RuntimeSettings, 'serverVersion' | 'updatedAt'>;

export function SettingsPage() {
  const connection = useConnectionStore((s) => s.status);
  const snapshot = useEntityStore((s) => s.runtimeSettings);
  const runtime = useRequest(client.runtime);
  const health = useRequest(client.health);
  const settings = runtime.value && runtime.value.updatedAt > (snapshot?.updatedAt ?? -1) ? runtime.value : snapshot;
  const [draft, setDraft] = useState<Partial<RuntimeInput>>({});
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const [token, setToken] = useState('');
  const [tokenMessage, setTokenMessage] = useState('');
  const quiet = useUiStore((s) => s.quietVisuals);
  const zoom = useUiStore((s) => s.zoom);
  const fit = useUiStore((s) => s.fit);
  const update = <K extends keyof RuntimeInput>(key: K, value: RuntimeInput[K]) => setDraft((current) => ({ ...current, [key]: value }));
  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSaving(true); setMessage('');
    try {
      const saved = await client.updateRuntime(draft);
      useEntityStore.setState((s) => ({
        runtimeSettings: !s.runtimeSettings || saved.updatedAt >= s.runtimeSettings.updatedAt ? saved : s.runtimeSettings,
      }));
      setDraft({});
      setMessage('后端运行设置已保存');
    } catch (error) { setMessage(errorText(error)); }
    finally { setSaving(false); }
  };
  const saveToken = (value: string) => {
    try {
      saveAccessToken(value);
      setToken('');
      setTokenMessage(value.trim() ? '访问令牌已保存到当前标签页。' : '当前标签页的访问令牌已清除。');
    } catch { setTokenMessage('当前浏览器无法保存会话数据。'); }
  };
  const roomId = useRoomSelection((s) => s.id);
  const room = useEntityStore((s) => s.rooms?.find(item => item.id === roomId));
  const [archiveSaving, setArchiveSaving] = useState(false);
  const [archiveError, setArchiveError] = useState('');
  const setAutoArchive = async (enabled: boolean) => {
    setArchiveSaving(true); setArchiveError('');
    try {
      await client.setRoomAutoArchive(roomId, enabled);
      const { roomsRevision, codexWatcher } = useEntityStore.getState();
      updateRoomDirectory(await client.rooms(), codexWatcher, roomsRevision);
    } catch (error) { setArchiveError(errorText(error)); }
    finally { setArchiveSaving(false); }
  };
  const available = connection === 'connected';
  return <Page title="系统设置" icon={Settings2}>
    <section className="settings-box">
      <header><Settings2 size={17} /><h2>后端运行设置</h2></header>
      <div className="service-health">
        <Activity size={16} /><b>{connection === 'demo' ? '演示数据' : health.value?.status === 'ok' ? '本地服务正常' : health.loading ? '正在检查本地服务…' : '本地服务暂不可用'}</b>
        {(health.value?.serverVersion ?? settings?.serverVersion) && <small>版本 {health.value?.serverVersion ?? settings?.serverVersion}</small>}
        {!available && connection !== 'demo' && <small>实时连接尚未建立</small>}
      </div>
      {runtime.error && <p role="alert" className="request-error">{runtime.error} <button type="button" className="action" onClick={runtime.reload}>重试读取</button></p>}
      {settings && <form onSubmit={(event) => void save(event)}>
        <fieldset className="runtime-fields" disabled={!available || saving}>
          <label className="setting-row"><span>最大并发数 <small>1–32，保存后立即生效</small></span>
            <input type="number" min="1" max="32" required value={Number.isNaN(draft.maxConcurrency) ? '' : draft.maxConcurrency ?? settings.maxConcurrency}
              onChange={(e) => update('maxConcurrency', e.target.valueAsNumber)} /></label>
          <label className="setting-row"><span>默认工作区路径</span>
            <input className="path-input" required value={draft.defaultWorkspace ?? settings.defaultWorkspace}
              onChange={(e) => update('defaultWorkspace', e.target.value)} /></label>
          <label className="setting-row"><span>默认执行模型</span><input required value={draft.defaultWorkerModel ?? settings.defaultWorkerModel}
            onChange={(e) => update('defaultWorkerModel', e.target.value)} /></label>
          <label className="setting-row"><span>默认推理强度</span><select value={draft.defaultWorkerReasoningEffort ?? settings.defaultWorkerReasoningEffort}
            onChange={(e) => update('defaultWorkerReasoningEffort', e.target.value)}>
            {!efforts[settings.defaultWorkerReasoningEffort] && <option value={settings.defaultWorkerReasoningEffort}>{settings.defaultWorkerReasoningEffort}</option>}
            {Object.entries(efforts).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select></label>
          <p>托管工作代理预算 · 0 关闭对应限制，下次续接前检查。批准后重新计数。</p>
          {([
            ['workerTurnBudget', '每阶段 CLI 轮数'],
            ['workerInputTokenBudget', '每阶段输入 Token（含缓存）'],
            ['workerRepeatLimit', '连续相同操作与结果次数'],
          ] as const).map(([key, label]) => <label className="setting-row" key={key}><span>{label}</span>
            <input type="number" name={key} min="0" max={Number.MAX_SAFE_INTEGER} step="1" required
              value={Number.isNaN(draft[key]) ? '' : draft[key] ?? settings[key]}
              onChange={(e) => update(key, e.target.valueAsNumber)} /></label>)}
          <label className="setting-row"><span>Git 工作树隔离</span><input type="checkbox" checked={draft.worktreeIsolationEnabled ?? settings.worktreeIsolationEnabled}
            onChange={(e) => update('worktreeIsolationEnabled', e.target.checked)} /></label>
          <div className="actions"><button className="action primary" disabled={!Object.keys(draft).length}>{saving ? '保存中…' : '保存运行设置'}</button></div>
        </fieldset>
        {message && <p role="status">{message}</p>}
      </form>}
      {room && room.id !== DEFAULT_ROOM_ID && <label className="setting-row"><span>任务完成后自动归档 <small>{room.name}</small></span>
        <input type="checkbox" checked={room.autoArchive ?? true} disabled={!available || archiveSaving}
          onChange={(e) => void setAutoArchive(e.target.checked)} /></label>}
      {archiveError && <p role="alert" className="request-error">{archiveError}</p>}
      <form className="token-form" onSubmit={(e) => { e.preventDefault(); saveToken(token); }}>
        <label htmlFor="access-token"><KeyRound size={15} /> 本地访问令牌 <small>当前标签页 · {accessToken() ? '已设置' : '未设置'}</small></label>
        <div className="actions">
          <input id="access-token" type="password" value={token} onChange={(e) => setToken(e.target.value)} autoComplete="off" placeholder="输入本地服务的访问令牌" />
          <button className="action" disabled={!token.trim()}>应用令牌</button>
          <button className="action" type="button" onClick={() => saveToken('')} disabled={!accessToken()}>清除</button>
        </div>
        {tokenMessage && <p role="status">{tokenMessage}</p>}
      </form>
      <QuotaSettingsSection />
    </section>
    <section className="settings-box"><header><Monitor size={17} /><h2>前端显示偏好</h2></header>
      <div className="setting-row"><span>昼夜策略</span><ThemePicker /></div>
      <label className="setting-row"><span>安静模式 <small>关闭光脉、雨丝与粒子</small></span><input type="checkbox" checked={quiet}
        onChange={(e) => useUiStore.setState({ quietVisuals: e.target.checked })} /></label>
      <label className="setting-row"><span>默认像素缩放</span><select value={fit ? 'fit' : zoom} onChange={(e) => {
        const value = e.target.value;
        if (value === 'fit') useUiStore.getState().fitAll();
        else useUiStore.setState({ fit: false, zoom: Number(value) });
      }}><option value="fit">适应窗口</option>
        {zoomLevels.map((scale) => <option key={scale} value={scale}>{scale} 倍</option>)}</select></label>
    </section>
  </Page>;
}

import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Gauge, RefreshCw, X } from 'lucide-react';
import type { ProviderQuotaSnapshot, ProviderQuotaStatus } from '@pixel-net-cafe/shared';
import { client } from '../api/client';
import { errorText } from '../api/useRequest';
import { updateQuotas, useConnectionStore, useEntityStore } from '../stores/domain';
import { useUiStore } from '../stores/ui';
import { dateTime, timeFormat } from './data';

const statusLabels: Record<ProviderQuotaStatus, string> = {
  available: '已核验',
  stale: '缓存快照',
  unavailable: '暂不可用',
};

const sourceLabels: Record<string, string> = {
  'codex-app-server': 'Codex CLI App Server',
  'gemini-code-assist': 'Gemini Code Assist',
  'antigravity-cli': 'Antigravity CLI',
  'demo-preview': '演示预览数据',
};

const providerTitles = {
  gemini: { name: 'Gemini', role: '店长侧' },
  codex: { name: 'Codex', role: '员工侧' },
} as const;

export function quotaTone(percent: number | null, status: ProviderQuotaStatus): 'ok' | 'warn' | 'danger' | 'unknown' {
  if (status === 'unavailable' || percent === null) return 'unknown';
  if (percent <= 5) return 'danger';
  if (percent <= 20) return 'warn';
  return 'ok';
}

export function formatQuotaPercent(percent: number | null): string {
  if (percent === null || Number.isNaN(percent)) return '--';
  const rounded = Math.round(percent);
  return rounded + '%';
}

export function formatReset(resetAt: number | null, now = Date.now()): string {
  if (resetAt === null) return '重置时间未知';
  const diff = resetAt - now;
  const formatted = dateTime.format(resetAt);
  if (diff <= 0) return '即将重置 · ' + formatted;
  const mins = Math.ceil(diff / 60_000);
  if (mins < 60) return `约 ${mins} 分钟后重置 · ${formatted}`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) {
    const rem = mins % 60;
    return rem ? `约 ${hours} 小时 ${rem} 分钟后重置 · ${formatted}` : `约 ${hours} 小时后重置 · ${formatted}`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours ? `约 ${days} 天 ${remHours} 小时后重置 · ${formatted}` : `约 ${days} 天后重置 · ${formatted}`;
}

function useQuotaRefresh() {
  const connection = useConnectionStore((s) => s.status);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const canRefresh = connection === 'connected';
  const refresh = async () => {
    if (!canRefresh || refreshing) return;
    setRefreshing(true);
    setError('');
    try {
      const updated = await client.refreshQuotas();
      updateQuotas(updated);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setRefreshing(false);
    }
  };
  return { canRefresh, refreshing, error, refresh };
}

function overallTone(gemini?: ProviderQuotaSnapshot, codex?: ProviderQuotaSnapshot): 'ok' | 'warn' | 'danger' | 'unknown' {
  const tones = [
    gemini ? quotaTone(gemini.primaryRemainingPercent, gemini.status) : 'unknown',
    codex ? quotaTone(codex.primaryRemainingPercent, codex.status) : 'unknown',
  ];
  if (tones.includes('danger')) return 'danger';
  if (tones.includes('warn')) return 'warn';
  if (tones.includes('ok')) return 'ok';
  return 'unknown';
}

export function QuotaTrigger() {
  const quotas = useEntityStore((s) => s.providerQuotas);
  const open = useUiStore((s) => s.quotaOpen);
  const toggleQuota = useUiStore((s) => s.toggleQuota);
  const gemini = quotas?.gemini;
  const codex = quotas?.codex;
  const tone = overallTone(gemini, codex);
  const gTone = gemini ? quotaTone(gemini.primaryRemainingPercent, gemini.status) : 'unknown';
  const cTone = codex ? quotaTone(codex.primaryRemainingPercent, codex.status) : 'unknown';
  return <button type="button"
    className={'metric quota-trigger ' + (tone === 'danger' ? 'is-danger' : tone === 'warn' ? 'is-warn' : '')}
    aria-expanded={open} aria-haspopup="dialog" aria-label="订阅额度明细"
    title="点击查看 Gemini 与 Codex 订阅剩余额度"
    onClick={() => toggleQuota()}>
    <Gauge size={14} />
    <span className="quota-pair">
      <span className={'quota-chip ' + gTone}><i aria-hidden="true" /><small className="quota-full">Gemini</small><small className="quota-short">G</small><b>{formatQuotaPercent(gemini?.primaryRemainingPercent ?? null)}</b></span>
      <span className="quota-sep" aria-hidden="true">·</span>
      <span className={'quota-chip ' + cTone}><i aria-hidden="true" /><small className="quota-full">Codex</small><small className="quota-short">C</small><b>{formatQuotaPercent(codex?.primaryRemainingPercent ?? null)}</b></span>
    </span>
  </button>;
}

function ProviderBlock({ snapshot }: { snapshot: ProviderQuotaSnapshot }) {
  const meta = providerTitles[snapshot.provider];
  const codexRoom = useEntityStore(s => s.commander?.agent.provider === 'codex');
  const sourceLabel = snapshot.source ? (sourceLabels[snapshot.source] ?? snapshot.source) : '未配置来源';
  return <section className="quota-provider">
    <header>
      <div className="quota-provider-name">
        <strong>{meta.name}</strong>
        <small>{codexRoom ? (snapshot.provider === 'codex' ? '店长与员工' : 'Gemini 房间') : meta.role}</small>
        {snapshot.planLabel && <span className="quota-plan">{snapshot.planLabel}</span>}
      </div>
      <span className={'quota-badge ' + snapshot.status}>{statusLabels[snapshot.status]}</span>
    </header>
    {snapshot.windows.length > 0 ? <ul className="quota-windows">
      {snapshot.windows.map((w) => {
        const pct = w.remainingPercent;
        const tone = quotaTone(pct, snapshot.status);
        return <li key={w.id} className="quota-window">
          <div className="quota-window-head">
            <span>{w.label}</span>
            <strong className={'quota-pct ' + tone}>{formatQuotaPercent(pct)}</strong>
          </div>
          <div className="quota-bar" aria-hidden="true">
            <span className={'quota-bar-fill ' + tone} style={{ width: pct === null ? '0%' : `${Math.max(0, Math.min(100, pct))}%` }} />
          </div>
          <div className="quota-window-meta">
            <small>{formatReset(w.resetAt)}</small>
            {w.detail && <small>{w.detail}</small>}
          </div>
        </li>;
      })}
    </ul> : <p className="quota-empty">{snapshot.note ?? '暂无可用额度窗口'}</p>}
    {snapshot.windows.length > 0 && snapshot.note && <p className="quota-note">{snapshot.note}</p>}
    <footer>
      <small>来源：{sourceLabel}</small>
      <small>{snapshot.fetchedAt ? '更新于 ' + timeFormat.format(snapshot.fetchedAt) : '尚未查询'}</small>
    </footer>
  </section>;
}

export function QuotaPopover() {
  const open = useUiStore((s) => s.quotaOpen);
  const toggleQuota = useUiStore((s) => s.toggleQuota);
  const quotas = useEntityStore((s) => s.providerQuotas);
  const connection = useConnectionStore((s) => s.status);
  const { canRefresh, refreshing, error, refresh } = useQuotaRefresh();
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target || ref.current?.contains(target) || target.closest('.quota-trigger')) return;
      toggleQuota(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') toggleQuota(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, toggleQuota]);

  if (!open) return null;

  return <div ref={ref} className="quota-popover" role="dialog" aria-label="两家订阅剩余额度">
    <header className="quota-popover-head">
      <div>
        <h3>订阅剩余额度</h3>
        <small>{connection === 'demo' ? '演示预览数据' : quotas ? '后台每 5 分钟自动更新' : '等待本地服务快照'}</small>
      </div>
      <div className="quota-popover-actions">
        <button type="button" className="action" disabled={!canRefresh || refreshing} onClick={() => void refresh()}>
          <RefreshCw size={13} className={refreshing ? 'spin' : undefined} />
          <span>{refreshing ? '刷新中…' : '刷新'}</span>
        </button>
        <button type="button" className="icon-btn" aria-label="关闭额度面板" onClick={() => toggleQuota(false)}>
          <X size={15} />
        </button>
      </div>
    </header>
    {error && <p role="alert" className="quota-error">{error}</p>}
    {quotas ? <div className="quota-providers">
      <ProviderBlock snapshot={quotas.gemini} />
      <ProviderBlock snapshot={quotas.codex} />
    </div> : <p className="quota-empty">尚未收到本地服务的额度快照。</p>}
  </div>;
}

export function QuotaLowBanner() {
  const quotas = useEntityStore((s) => s.providerQuotas);
  const toggleQuota = useUiStore((s) => s.toggleQuota);
  if (!quotas) return null;
  const warnings = [quotas.gemini, quotas.codex].filter((item) =>
    item.status !== 'unavailable' && item.primaryRemainingPercent !== null && item.primaryRemainingPercent <= 20);
  if (!warnings.length) return null;
  const severe = warnings.some((item) => (item.primaryRemainingPercent ?? 100) <= 5);
  const text = warnings.map((item) => {
    const name = providerTitles[item.provider].name;
    const pct = item.primaryRemainingPercent ?? 0;
    return pct === 0 ? `${name} 额度已耗尽` : `${name} 剩余 ${Math.round(pct)}%`;
  }).join('；');
  return <div className={'quota-low-banner ' + (severe ? 'is-danger' : 'is-warn')} role="status">
    <AlertTriangle size={14} />
    <span>{text}，派发任务前请留意余量</span>
    <button type="button" onClick={() => toggleQuota(true)}>查看明细</button>
  </div>;
}

export function QuotaSettingsSection() {
  const quotas = useEntityStore((s) => s.providerQuotas);
  const { canRefresh, refreshing, error, refresh } = useQuotaRefresh();
  const rows = quotas ? [quotas.gemini, quotas.codex] : [];
  return <div className="quota-settings">
    <div className="quota-settings-head">
      <span>订阅额度探测状态 <small>仅本地后端只读查询，不经前端传递凭证</small></span>
      <button type="button" className="action" disabled={!canRefresh || refreshing} onClick={() => void refresh()}>
        <RefreshCw size={13} className={refreshing ? 'spin' : undefined} />
        <span>{refreshing ? '刷新中…' : '立即刷新额度'}</span>
      </button>
    </div>
    {error && <p role="alert" className="request-error">{error}</p>}
    {rows.length ? rows.map((item) => {
      const meta = providerTitles[item.provider];
      const sourceLabel = item.source ? (sourceLabels[item.source] ?? item.source) : '未获取到来源';
      return <div className="setting-row quota-setting-row" key={item.provider}>
        <span>
          <strong>{meta.name}</strong>{item.planLabel ? ` · ${item.planLabel}` : ''}
          <small>{item.note ? item.note : `来源：${sourceLabel}`}{item.fetchedAt ? ` · ${timeFormat.format(item.fetchedAt)}` : ''}</small>
        </span>
        <span className={'quota-badge ' + item.status}>
          {statusLabels[item.status]}{item.primaryRemainingPercent !== null ? ` · 剩余 ${formatQuotaPercent(item.primaryRemainingPercent)}` : ''}
        </span>
      </div>;
    }) : <p className="muted">尚未收到本地服务的额度快照。</p>}
  </div>;
}

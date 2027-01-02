import { useCallback, useState } from 'react';
import type { AgentEvent } from '@pixel-net-cafe/shared';
import { client } from '../../api/client';
import { useRequest } from '../../api/useRequest';
import { useConnectionStore } from '../../stores/domain';

const number = new Intl.NumberFormat('zh-CN');
const percent = new Intl.NumberFormat('zh-CN', {style:'percent',maximumFractionDigits:2});
const count = (n: number | null) => n === null ? '未知' : number.format(n);

function usageSequence(latest: number, event: AgentEvent) {
  const payload = event.payload as {runtime?: string;task?: unknown;agent?: unknown;source?: string} | null;
  const relevant = (event.type === 'status_change' && (payload?.task || payload?.agent ||
    ['token_count','turn.completed','turn.failed'].includes(payload?.runtime ?? ''))) ||
    (event.type === 'message' && event.source === 'gemini' && !payload?.source) || event.type === 'error';
  return relevant ? Math.max(latest,event.sequence) : latest;
}

export function UsageDetails({ scope, id, roomId, live = [] }: {
  scope:'tasks' | 'sessions'; id:string; roomId?:string; live?:readonly AgentEvent[];
}) {
  const [open, setOpen] = useState(false);
  const demo = useConnectionStore(s => s.status === 'demo');
  const sequence = open ? live.reduce(usageSequence,0) : 0;
  const load = useCallback(() => client.usage(scope,id,roomId), [scope,id,roomId,sequence]);
  const { value, error, reload } = useRequest(open ? load : null);
  if (demo) return null;
  return <details className="usage-details" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>{scope === 'tasks' ? '任务用量' : '店长会话用量'}</summary>
    {open && (error ? <p>{error} <button className="action" onClick={reload}>重试</button></p>
      : !value ? <p>正在读取本地记录…</p>
      : value.status === 'unknown' ? <p>暂无可核对的模型用量记录。</p>
      : <>
        <dl>
          <div><dt>模型请求</dt><dd>{count(value.requests)}</dd></div>
          <div><dt>总输入</dt><dd>{count(value.inputTokens)}</dd></div>
          <div><dt>缓存命中率</dt><dd>{value.cacheHitRate === null ? '未知' : percent.format(value.cacheHitRate)}</dd></div>
          <div><dt>缓存输入</dt><dd>{count(value.cachedInputTokens)}</dd></div>
          <div><dt>未缓存输入</dt><dd>{count(value.uncachedInputTokens)}</dd></div>
          <div><dt>总输出</dt><dd>{count(value.outputTokens)}</dd></div>
        </dl>
        <p>{value.status === 'partial' && '记录不完整。'}输出含推理 {count(value.reasoningOutputTokens)} Token。仅统计本地回执，账户扣量以官方记录为准。</p>
      </>)}
  </details>;
}

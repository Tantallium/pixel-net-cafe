import type { AgentEvent } from '@pixel-net-cafe/shared';
import { eventPayload, toolRuns } from './events';
import { useEventPages } from './useEventPages';
import { timeFormat } from '../data';

const show = (value: unknown) => typeof value === 'string' ? value : JSON.stringify(value, null, 2);
export function ToolsPanel({ taskId, live }: { taskId: string; live: readonly AgentEvent[] }) {
  const { events, error, loading, canLoad, loadEarlier } = useEventPages({ taskId }, live, 'tool_start,tool_end');
  const runs = toolRuns(events);
  return <section className="tool-panel work-scroll" aria-label="终端与工具">
    {error && <p className="request-error" role="alert">{error}</p>}
    {canLoad && <button className="action" disabled={loading} onClick={() => void loadEarlier()}>加载更早记录</button>}
    {!runs.length && <p className="empty">{loading ? '正在读取工具记录…' : '暂无工具记录。'}</p>}
    {runs.map(({ key, start, end }, index) => {
      const input = eventPayload(start?.payload);
      const output = eventPayload(end?.payload);
      const name = input.name ?? output.name ?? input.text ?? output.text ?? '工具调用';
      const args = input.arguments ?? input.input ?? input.target ?? output.arguments ?? output.target;
      const command = input.command ?? output.command;
      const result = output.aggregated_output ?? output.output ?? output.result ?? output.error;
      const exit = output.exit_code ?? output.exitCode;
      const duration = output.durationMs ?? output.duration_ms ?? (start && end ? Math.max(0, end.timestamp - start.timestamp) : null);
      return <details className="tool-entry" key={key} open={index === 0 ? true : undefined}>
        <summary><strong>{String(command ?? name)}</strong><time>{timeFormat.format((start ?? end)!.timestamp)}</time>
          <span>{!end ? '等待结果' : exit != null ? '退出码 ' + exit : '已返回'}</span>
          {duration != null && <span>{Number(duration).toLocaleString('zh-CN')} 毫秒</span>}
        </summary>
        {command != null && <div className="tool-meta">工具 <code>{String(name)}</code></div>}
        {args != null && <><small>输入参数</small><pre>{show(args)}</pre></>}
        {result != null && <><small>输出内容</small><pre>{show(result)}</pre></>}
        {args == null && result == null && <p className="muted">暂无输入参数或输出记录。</p>}
      </details>;
    })}
  </section>;
}

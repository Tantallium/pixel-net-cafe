import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { ArrowDown, ChevronRight, ListFilter } from 'lucide-react';
import type { AgentEvent } from '@pixel-net-cafe/shared';
import { useUiStore } from '../../stores/ui';
import { summarize, timeFormat, types as typeLabels } from '../data';
import { eventGroups, groupEvents, noEvents } from './events';
import { useEventPages } from './useEventPages';

export function Timeline({ scope, live = noEvents, readOnly = false, conversation = false, onSelectTask }: {
  scope: Parameters<typeof useEventPages>[0]; live?: readonly AgentEvent[];
  readOnly?: boolean; conversation?: boolean; onSelectTask?: (taskId: string) => void;
}) {
  const [filters, setFilters] = useState<string[]>([]);
  const filter = conversation ? 'message,progress,plan_update,error' : eventGroups
    .filter((group) => filters.includes(group.label)).flatMap((group) => group.types).join(',');
  return <section className="timeline" aria-label={conversation ? '对话与汇总' : '活动时间线'}>
    {!conversation && !readOnly && <div className="timeline-filters" aria-label="筛选事件类型">
      <ListFilter size={15} />
      <button className="filter-pill" aria-pressed={!filters.length} onClick={() => setFilters([])}>全部</button>
      {eventGroups.map(({ label }) => <button key={label} className="filter-pill" aria-pressed={filters.includes(label)}
        onClick={() => setFilters((current) => current.includes(label) ? current.filter((x) => x !== label) : [...current, label])}>{label}</button>)}
    </div>}
    <TimelineList onSelectTask={onSelectTask} key={filter} scope={scope} live={live} filter={filter || undefined} />
  </section>;
}

function TimelineList({ scope, live, filter, onSelectTask = (id) => useUiStore.getState().selectTask(id, true) }: {
  scope: Parameters<typeof useEventPages>[0]; live: readonly AgentEvent[]; filter?: string;
  onSelectTask?: (taskId: string) => void;
}) {
  const { events, loading, error, loadEarlier, canLoad } = useEventPages(scope, live, filter);
  const rows = useMemo(() => groupEvents(events), [events]);
  const [following, setFollowing] = useState(true);
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set());
  const scrollRef = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const anchor = useRef<number | null>(null);
  const virtual = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    getItemKey: (index) => rows[index].key,
    estimateSize: () => 40,
    overscan: 7,
  });
  const bottom = () => {
    if (rows.length) virtual.scrollToIndex(rows.length - 1, { align: 'end' });
  };
  useLayoutEffect(() => {
    if (anchor.current !== null) {
      const index = rows.findIndex((row) => row.events.some((event) => event.sequence === anchor.current));
      anchor.current = null;
      if (index >= 0) virtual.scrollToIndex(index, { align: 'start' });
    } else if (follow.current) bottom();
  }, [events, expanded]);
  function onScroll() {
    const element = scrollRef.current!;
    const next = element.scrollHeight - element.scrollTop - element.clientHeight < 20;
    follow.current = next;
    setFollowing(next);
  }
  const load = () => {
    follow.current = false;
    setFollowing(false);
    void loadEarlier(() => {
      const offset = scrollRef.current?.scrollTop ?? 0;
      const first = virtual.getVirtualItems().find((row) => row.end > offset);
      anchor.current = first ? rows[first.index].key : null;
    });
  };
  const eventRow = (event: AgentEvent) => {
    const data = event.payload as {role?:string;taskId?:unknown} | null;
    const taskId = event.source === 'backend' && event.type === 'message' && data?.role === 'worker_result'
      && typeof data.taskId === 'string' ? data.taskId : null;
    return <>
      <time>{timeFormat.format(event.timestamp)}</time>
      <span className="event-kind" data-type={taskId ? 'receipt' : event.type}>{taskId ? '任务回执' : typeLabels[event.type]}</span>
      <span className="event-text">{summarize(event)}</span>
      {taskId && <button type="button" className="action receipt-link" onClick={() => onSelectTask(taskId)}>查看任务</button>}
    </>;
  };
  return <>
    <div className="timeline-toolbar">
      <span>{events.length ? '已加载 ' + events.length + ' 条' : '活动记录'}</span>
      <div className="actions">
        {canLoad && <button className="action" type="button" disabled={loading} onClick={load}>加载更早记录</button>}
        {!following && <button className="action" type="button" onClick={() => {
          follow.current = true; setFollowing(true); bottom();
        }}><ArrowDown size={13} />回到底部</button>}
      </div>
    </div>
    {error && <p className="request-error" role="alert">{error}</p>}
    {!rows.length && <p className="empty">{loading ? '正在读取活动…' : '暂无匹配的活动。'}</p>}
    <div className="timeline-viewport" ref={scrollRef} onScroll={onScroll} tabIndex={0} aria-label="活动记录">
      <div className="timeline-virtual" style={{ height: virtual.getTotalSize() }}>
        {virtual.getVirtualItems().map((item) => {
          const row = rows[item.index];
          const open = expanded.has(row.key);
          return <div key={item.key} data-index={item.index} ref={virtual.measureElement}
            className="timeline-entry" style={{ transform: 'translateY(' + item.start + 'px)' }}>
            {row.events.length === 1 ? <div className="event-row">{eventRow(row.events[0])}</div> : <>
              <button type="button" className="event-row event-group" aria-expanded={open} onClick={() => {
                setExpanded((old) => {
                  const next = new Set(old);
                  if (!next.delete(row.key)) next.add(row.key);
                  return next;
                });
              }}><ChevronRight size={14} /><time>{timeFormat.format(row.events[0].timestamp)}</time>
                <span className="event-kind" data-type={row.events[0].type}>{typeLabels[row.events[0].type]}</span>
                <span>{row.events.length} 条连续记录</span>
              </button>
              {open && <div className="group-events">{row.events.map((event) =>
                <div className="event-row" key={event.sequence}>{eventRow(event)}</div>)}</div>}
            </>}
          </div>;
        })}
      </div>
    </div>
  </>;
}

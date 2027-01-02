import { useEffect, useMemo, useState } from 'react';
import type { AgentEvent, PaginatedEventsResponse } from '@pixel-net-cafe/shared';
import { client } from '../../api/client';
import { errorText } from '../../api/useRequest';
import { useConnectionStore, useEntityStore } from '../../stores/domain';
import { mergeEvents } from './events';

type Scope = ({ taskId: string } | { sessionId: string }) & { roomId?: string };

export function useEventPages(scope: Scope, live: readonly AgentEvent[], types?: string) {
  const status = useConnectionStore((s) => s.status);
  const revision = useEntityStore((s) => s.snapshotRevision);
  const roomId = scope.roomId;
  const id = 'taskId' in scope ? scope.taskId : scope.sessionId;
  const fetchPage = 'taskId' in scope ? client.events : client.sessionEvents;
  const [state, setState] = useState<{ history: AgentEvent[]; page?: PaginatedEventsResponse }>({ history: [] });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (status === 'demo' || !id) return;
    let active = true;
    setLoading(true);
    setError('');
    void fetchPage(id, { types, limit: 100 }, roomId).then((page) => {
      if (active) setState({ page, history: page.items });
    }).catch((error: unknown) => {
      if (active) setError(errorText(error));
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [id, roomId, fetchPage, types, status, revision, attempt]);

  const loadEarlier = async (beforeUpdate?: () => void) => {
    if (loading || status === 'demo') return;
    if (!state.page) { setAttempt((value) => value + 1); return; }
    const beforeSeq = state.page.nextBeforeSeq;
    if (!state.page.hasMore || beforeSeq === null) return;
    setLoading(true);
    setError('');
    try {
      const page = await fetchPage(id, { types, beforeSeq, limit: 100 }, roomId);
      beforeUpdate?.();
      setState((current) => current.page?.nextBeforeSeq === beforeSeq
        ? { page, history: [...page.items, ...current.history] } : current);
    } catch (error) { setError(errorText(error)); }
    finally { setLoading(false); }
  };
  const events = useMemo(() => mergeEvents(state.history, live, types), [state.history, live, types]);
  return { events, loading, error, loadEarlier, canLoad: id && status !== 'demo' && (state.page?.hasMore ?? !!error) };
}

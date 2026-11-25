import { useEffect, useRef, useState } from 'react';
import { useConnectionStore, useEntityStore } from '../stores/domain';
import { client } from './client';
import { isTerminalTask, mergeRecords, preferTask } from '../stores/records';

export const errorText = (error: unknown) => error instanceof Error && error.name === 'Error'
  ? error.message : '请检查填写内容后重试';

export { mergeRecords, preferUpdated } from '../stores/records';

export function useRequest<T>(load: (() => Promise<T>) | null, scope?: 'history') {
  const refreshHistory = scope === 'history';
  const status = useConnectionStore((s) => s.status);
  const revision = useEntityStore((s) => s.snapshotRevision);
  const history = useEntityStore((s) => refreshHistory ? s.historyRevision : 0);
  const [state, setState] = useState<{ load: typeof load; revision?: number; value?: T; error?: string }>({ load: null });
  const [attempt, setAttempt] = useState(0);
  const generation = useRef(0);
  useEffect(() => {
    if (!load || status === 'demo') return;
    const id = ++generation.current;
    const current = () => id === generation.current && revision === useEntityStore.getState().snapshotRevision &&
      (!refreshHistory || history === useEntityStore.getState().historyRevision);
    void load().then((value) => {
      if (current()) setState({ load, revision, value });
    }).catch((error: unknown) => {
      if (current()) setState(previous => ({ ...(previous.load === load ? previous : {}), load, error: errorText(error) }));
    });
    return () => { generation.current++; };
  }, [load, attempt, revision, history, refreshHistory, status]);
  const result = status !== 'demo' && state.load === load ? state : undefined;
  return { value: result?.value, predatesSnapshot: result?.revision !== revision,
    ready: status === 'demo' || result?.value !== undefined, error: result?.error, loading: !!load && status !== 'demo' && !result,
    reload: () => { generation.current++; setState({ load: null }); setAttempt((n) => n + 1); } };
}

export function useTaskHistory(enabled = true) {
  const live = useEntityStore(s => s.tasks);
  const request = useRequest(enabled ? client.tasks : null, 'history');
  const history = request.predatesSnapshot ? request.value?.filter(isTerminalTask) : request.value;
  return { ...request, tasks: mergeRecords(history, live, preferTask) };
}

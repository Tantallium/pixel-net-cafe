import { DEFAULT_ROOM_ID } from '@pixel-net-cafe/shared';
import { useRoomSelection } from '../stores/roomSelection';
import { selectRoom } from '../stores/ui';
import { WsClientFrameSchema, WsServerFrameSchema, SeatSchema } from '@pixel-net-cafe/protocol';
import type { AgentEvent, WsClientFrame, WsServerFrame } from '@pixel-net-cafe/shared';
import { applyDeltas, installSnapshot, updateQuotas, updateRoomDirectory, useEntityStore, useConnectionStore, useEventStore, type Delta } from '../stores/domain';
import { createSequenceBatcher } from './batcher';
import { accessToken, client, credentialChanged } from './client';

export function toDeltas(frame: WsServerFrame): Delta[] {
  if (frame.kind === 'seat_change' || frame.kind === 'queue_change') return [frame];
  const events = frame.kind === 'event' ? [frame.data] : frame.kind === 'events_batch' ? frame.data : [];
  return events.map((event): Delta => {
    const p = event.payload && typeof event.payload === 'object' ? event.payload as Record<string, unknown> : {};
    if (event.type === 'seat_change') {
      const seat = SeatSchema.safeParse(p.seat ?? p);
      if (seat.success) return { kind: 'seat_change', seat: seat.data, sequence: event.sequence, timestamp: event.timestamp, reason: String(p.reason ?? ''), event };
    }
    if (event.type === 'queue_change' && typeof p.queuedTaskCount === 'number') {
      const queuedTaskIds = Array.isArray(p.queuedTaskIds) ? p.queuedTaskIds.filter(id => typeof id === 'string') : [];
      return { kind: 'queue_change', queuedTaskCount: p.queuedTaskCount, queuedTaskIds, sequence: event.sequence, timestamp: event.timestamp, event };
    }
    return { kind: 'event', sequence: event.sequence, event };
  });
}

export function startSocket(roomId: string = DEFAULT_ROOM_ID) {
  useConnectionStore.setState({ status: 'connecting' });
  let stopped = false;
  const revision = useRoomSelection.getState().revision;
  const current = () => !stopped && useRoomSelection.getState().revision === revision && useRoomSelection.getState().id === roomId;
  let disconnect: (() => void) | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let warning: ReturnType<typeof setTimeout> | undefined;
  let attempts = 0;
  let known = false;

  const warnAfterDelay = () => {
    warning ??= setTimeout(() => {
      warning = undefined;
      if (current()) useConnectionStore.setState({ status: 'reconnecting' });
    }, 1500);
  };

  const connect = () => {
    if (!current()) return;
    clearTimeout(retry);
    disconnect?.();
    const url = new URL('/ws', location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    url.searchParams.set('roomId', roomId);
    url.searchParams.set('rooms', '1');
    const token = accessToken();
    if (token) url.searchParams.set('token', token);
    const previous = useConnectionStore.getState().lastSequence;
    if (known) url.searchParams.set('lastSequence', String(previous));
    const ws = new WebSocket(url);
    let batcher: ReturnType<typeof createSequenceBatcher<Delta>> | undefined;
    let snapshotSequence = 0;
    let receivedSequence = 0;
    let waiting: Delta[] = [];
    let lastReply = Date.now();
    const send = (data: WsClientFrame) => ws.send(JSON.stringify(WsClientFrameSchema.parse(data)));
    const deadline = setTimeout(() => { if (!batcher) ws.close(); }, 5000);
    const monitor = setInterval(() => {
      if (Date.now() - lastReply > 40_000) ws.close();
      else if (ws.readyState === WebSocket.OPEN) send({ kind: 'ping', clientTime: Date.now() });
    }, 15_000);
    const cleanup = () => {
      ws.onmessage = null;
      ws.onclose = null;
      clearInterval(monitor);
      clearTimeout(deadline);
      batcher?.dispose();
    };
    disconnect = () => { cleanup(); ws.close(); };

    ws.onmessage = ({ data }) => {
      if (!current()) return;
      let frame: WsServerFrame;
      try {
        // The wire schema treats unknown payload as optional in its inferred type.
        frame = WsServerFrameSchema.parse(JSON.parse(String(data))) as WsServerFrame;
      } catch { return; }
      lastReply = Date.now();
      if (frame.kind === 'rooms_update') {
        updateRoomDirectory(frame.rooms, frame.codexWatcher);
        if (!frame.rooms.some(r => r.id === roomId)) selectRoom(DEFAULT_ROOM_ID);
        return;
      }
      if (frame.kind === 'snapshot') {
        if ((frame.data.activeRoomId ?? DEFAULT_ROOM_ID) !== roomId) return;
        clearTimeout(deadline);
        const resumed = known && previous <= frame.data.latestSequence;
        if (known && !resumed) useEventStore.setState({ byTask: {}, unassignedBySession: {}, latest: null, sceneEvents: [], dispatchPulses: [] });
        installSnapshot(frame.data, resumed);
        snapshotSequence = frame.data.latestSequence;
        receivedSequence = Math.max(receivedSequence, snapshotSequence);
        const resumeSequence = resumed ? previous : snapshotSequence;
        batcher?.dispose();
        batcher = createSequenceBatcher((batch) => {
          if (!current()) return;
          applyDeltas(batch, snapshotSequence);
          useConnectionStore.setState((s) => ({ lastSequence: Math.max(s.lastSequence, batch.at(-1)!.sequence) }));
        }, resumeSequence);
        known = true;
        attempts = 0;
        clearTimeout(warning);
        warning = undefined;
        useConnectionStore.setState({ status: 'connected', heartbeat: Date.now(), lastSequence: resumeSequence });
        send({ kind: 'resume', lastSequence: resumeSequence });
        batcher.push(...waiting);
        waiting = [];
        return;
      }
      if (frame.kind === 'heartbeat') {
        if (batcher && frame.latestSequence > receivedSequence) {
          reconnect();
          return;
        }
        useConnectionStore.setState({ heartbeat: Date.now() });
        return;
      }
      if (frame.kind === 'quota_update') {
        updateQuotas(frame.data);
        return;
      }
      const deltas = toDeltas(frame);
      for (const delta of deltas) receivedSequence = Math.max(receivedSequence, delta.sequence);
      if (batcher) batcher.push(...deltas);
      else waiting.push(...deltas);
    };
    ws.onclose = ({ code }) => {
      cleanup();
      disconnect = undefined;
      if (!current()) return;
      if (roomId !== DEFAULT_ROOM_ID) {
        if (code === 4001) { // Room archived
          selectRoom(DEFAULT_ROOM_ID);
          return;
        }
        const { roomsRevision } = useEntityStore.getState();
        void client.rooms().then(rooms => {
          if (current() && useEntityStore.getState().roomsRevision === roomsRevision && !rooms.some(room => room.id === roomId))
            selectRoom(DEFAULT_ROOM_ID);
        }).catch(() => {});
      }
      if (known) warnAfterDelay();
      else useConnectionStore.setState({ status: 'offline' });
      retry = setTimeout(connect, Math.min(5000, 700 * 2 ** attempts++));
    };
  };

  const reconnect = () => {
    if (!current()) return;
    attempts = 0;
    warnAfterDelay();
    connect();
  };
  const onVisible = () => { if (document.visibilityState === 'visible') reconnect(); };
  const onPageShow = (event: PageTransitionEvent) => { if (event.persisted) reconnect(); };
  window.addEventListener(credentialChanged, reconnect);
  window.addEventListener('online', reconnect);
  window.addEventListener('pageshow', onPageShow);
  globalThis.document?.addEventListener('visibilitychange', onVisible);
  connect();
  return () => {
    stopped = true;
    window.removeEventListener(credentialChanged, reconnect);
    window.removeEventListener('online', reconnect);
    window.removeEventListener('pageshow', onPageShow);
    globalThis.document?.removeEventListener('visibilitychange', onVisible);
    clearTimeout(retry);
    clearTimeout(warning);
    disconnect?.();
  };
}
export const eventDelta = (event: AgentEvent): Delta => ({ kind: 'event', sequence: event.sequence, event });

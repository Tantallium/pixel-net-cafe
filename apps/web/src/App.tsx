import { useEffect, useState, type CSSProperties } from 'react';
import { startSocket } from './api/wsClient';
import { DEFAULT_ROOM_ID } from '@pixel-net-cafe/shared';
import { savedRoom, useRoomSelection } from './stores/roomSelection';
import { ApiRequestError, client } from './api/client';
import { demoGptRoom, startDemo } from './api/demo';
import { clearSavedWorkbench, selectRoom, useUiStore } from './stores/ui';
import { installSnapshot, resetLiveState, useEntityStore } from './stores/domain';
import { useThemeEngine } from './themes/time';
import { BottomEventTicker, cycleTheme, LeftNavRail, TopStatusBar } from './components/Status';
import { QuotaPopover } from './components/QuotaStatus';
import { CanvasControlCluster, CompactRosterFallback, DemoSeatControl, PhaserCanvasHost } from './components/Overview';
import { HoverSummaryCard } from './components/HoverSummaryCard';
import { Workbench } from './components/workbench/index';
import { ApprovalsPage, HistoryPage, SettingsPage, TasksPage } from './pages/Management';

const pages = { tasks: TasksPage, history: HistoryPage, approvals: ApprovalsPage, settings: SettingsPage };

export function App() {
  useThemeEngine();
  const [demo, setDemo] = useState(() => new URLSearchParams(location.search).get('demo') === '1');
  const [sceneShare, setSceneShare] = useState<number>();
  const [sizing, setSizing] = useState(false);
  const route = useUiStore((s) => s.route);
  const selected = useUiStore((s) => s.selected);
  const max = useUiStore((s) => s.maximized);
  const roster = useUiStore((s) => s.roster);
  const overview = route === 'overview';
  const Page = !overview ? pages[route] : null;
  const roomId = useRoomSelection(s => s.id);
  useEffect(() => {
    if (demo) {
      if (roomId !== DEFAULT_ROOM_ID && roomId !== demoGptRoom) { selectRoom(DEFAULT_ROOM_ID, false); return; }
      return startDemo(roomId);
    }
    let current = true;
    const stop = startSocket(roomId);
    void client.snapshot().then(data => {
      if (current && !useEntityStore.getState().hasSnapshot && useRoomSelection.getState().id === roomId)
        installSnapshot(data);
    }).catch(error => {
      if (current && roomId !== DEFAULT_ROOM_ID && error instanceof ApiRequestError && [404, 409].includes(error.status))
        selectRoom(DEFAULT_ROOM_ID);
    });
    return () => { current = false; stop(); };
  }, [demo, roomId]);
  useEffect(() => {
    const handle = (e: KeyboardEvent) => {
      if (e.altKey || e.metaKey || e.ctrlKey || e.repeat) return;
      const s = useUiStore.getState();
      if (e.key === 'Escape') {
        if (s.quotaOpen) {
          s.toggleQuota(false);
          return;
        }
        if (s.selected !== null && s.route === 'overview') {
          s.close();
          return;
        }
      }
      if (e.target instanceof HTMLElement && (e.target.matches('input, textarea, select') || e.target.isContentEditable)) return;
      if (e.key === '0') s.select('commander');
      else if (/^[1-9]$/.test(e.key)) {
        const slot = Number(e.key) - 1;
        if (useEntityStore.getState().seats.some((seat) => seat.slotIndex === slot && seat.status !== 'free')) s.select(slot);
      } else if (e.key.toLowerCase() === 'f' && s.route === 'overview') s.fitAll();
      else if (e.key.toLowerCase() === 't') cycleTheme();
    };
    window.addEventListener('keydown', handle);
    return () => window.removeEventListener('keydown', handle);
  }, []);
  const split = overview && selected !== null;
  const resize = (percent: number) => setSceneShare(Math.max(28, Math.min(66, percent)));
  const enterDemo = () => {
    const url = new URL(location.href);
    url.searchParams.set('demo', '1');
    history.replaceState(null, '', url);
    useUiStore.getState().toggleQuota(false);
    selectRoom(DEFAULT_ROOM_ID, false);
    setDemo(true);
  };
  const exitDemo = () => {
    const url = new URL(location.href);
    url.searchParams.delete('demo');
    history.replaceState(null, '', url);
    useUiStore.getState().toggleQuota(false);
    useUiStore.getState().close();
    clearSavedWorkbench();
    resetLiveState();
    selectRoom(savedRoom(), false);
    setDemo(false);
  };
  return <div className="shell">
    <TopStatusBar onDemo={enterDemo} onExitDemo={exitDemo} />
    <QuotaPopover />
    <LeftNavRail />
    <div key={roomId} className={'stage ' + (split ? 'split ' : '') + (overview && max ? 'max ' : '') + (sizing ? 'resizing' : '')}
      style={sceneShare === undefined ? undefined : { '--scene-share': sceneShare + '%' } as CSSProperties}>
      <div className="scene-pane" aria-hidden={!overview || max}>
        <PhaserCanvasHost hidden={!overview || roster || max} />
        {overview && !max && <>
          {!split && <DemoSeatControl />}
          {roster && <CompactRosterFallback />}
          <CanvasControlCluster />
        </>}
      </div>
      {overview && !max && !roster && <HoverSummaryCard />}
      {split && !max && <div className="split-handle" role="separator" aria-label="调整画布宽度" aria-orientation="vertical"
        aria-valuemin={28} aria-valuemax={66} aria-valuenow={Math.round(sceneShare ?? (innerWidth >= 1600 ? 48 : 43))} tabIndex={0}
        onPointerDown={(event) => { event.currentTarget.setPointerCapture(event.pointerId); setSizing(true); }}
        onLostPointerCapture={() => setSizing(false)}
        onPointerMove={(event) => {
          if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
          const rect = event.currentTarget.parentElement!.getBoundingClientRect();
          resize((event.clientX - rect.left) * 100 / rect.width);
        }}
        onDoubleClick={() => setSceneShare(undefined)}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
          event.preventDefault();
          resize((sceneShare ?? (innerWidth >= 1600 ? 48 : 43)) + (event.key === 'ArrowLeft' ? -2 : 2));
        }} />}
      {overview && selected !== null && <Workbench target={selected} />}
      {Page && <Page />}
    </div>
    <BottomEventTicker />
  </div>;
}

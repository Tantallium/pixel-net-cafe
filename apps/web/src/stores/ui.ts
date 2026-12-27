import { create } from 'zustand';
import type { TaskStatus } from '@pixel-net-cafe/shared';
import { z } from 'zod';
import { ApiRequestError, client } from '../api/client';
import { useRoomSelection, roomKey } from './roomSelection';
import { resetLiveState, recordTask, useConnectionStore, useEntityStore } from './domain';

export type Route = 'overview' | 'tasks' | 'history' | 'approvals' | 'settings';
export type ThemeMode = 'day' | 'dusk' | 'night' | 'auto';
export type Target = 'commander' | number;
export type WorkTarget = Target | 'task';
export const zoomLevels = [1, 1.5, 2, 3] as const;
export const workerTabs = ['实时活动', '文件改动', '终端与工具', '会话历史'] as const;
export const commanderTabs = ['调度总览', '对话与汇总', '待审批请求', '历史目标'] as const;

export function selectRoom(id: string, persist = true) {
  if (useRoomSelection.getState().id === id) return;
  useUiStore.getState().close();
  clearSavedWorkbench();
  resetLiveState();
  useRoomSelection.setState(s => ({ id, revision: s.revision + 1 }));
  if (persist) { try { sessionStorage.setItem(roomKey, id); } catch { /* Private browsing. */ } }
}

const savedWorkbenchSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('commander'), agentId: z.string().nullable(), tab: z.enum(commanderTabs).nullable() }),
  z.object({ type: z.literal('worker'), taskId: z.string().nullable(), seatId: z.string().nullable(),
    readOnly: z.boolean(), tab: z.enum(workerTabs).nullable() }),
]);
const workbenchKey = 'pixel-net-cafe-workbench';
export function clearSavedWorkbench() {
  try { sessionStorage.removeItem(workbenchKey); } catch { /* Ignore unavailable session storage. */ }
}

interface UiState {
  route: Route;
  taskScope: 'all' | 'unconfirmed' | TaskStatus;
  selected: WorkTarget | null;
  selectedTaskId: string | null;
  readOnlyTask: boolean;
  workbenchTab: typeof workerTabs[number] | typeof commanderTabs[number] | null;
  decidingApprovals: string[];
  hover: { target: Target; x: number; y: number } | null;
  maximized: boolean;
  roster: boolean;
  quotaOpen: boolean;
  themeMode: ThemeMode;
  timeValue: number;
  quietVisuals: boolean;
  zoom: number;
  visualZoom: number;
  fit: boolean;
  fitRevision: number;
  select: (target: Target) => void;
  selectTask: (id: string, readOnly?: boolean) => void;
  close: () => void;
  navigate: (route: Route, taskScope?: 'all' | TaskStatus) => void;
  toggleQuota: (open?: boolean) => void;
  changeZoom: (steps: number) => void;
  fitAll: () => void;
}
const prefKey = 'pixel-net-cafe-appearance';
const themeModes: ThemeMode[] = ['auto', 'day', 'dusk', 'night'];
function readPreferences() {
  try {
    const p = JSON.parse(localStorage.getItem(prefKey) ?? '{}').state ?? {};
    return {
      themeMode: themeModes.includes(p.themeMode) ? p.themeMode as ThemeMode : 'auto' as const,
      quietVisuals: p.quietVisuals === true,
      zoom: zoomLevels.includes(p.zoom) ? Number(p.zoom) : 1,
      fit: p.fit !== false,
    };
  } catch { return { themeMode: 'auto' as const, quietVisuals: false, zoom: 1, fit: true }; }
}

function activeSeatForTask(seats: ReturnType<typeof useEntityStore.getState>['seats'], taskId: string) {
  return seats.find((item) => item.taskId === taskId && (item.status === 'active' || item.status === 'allocated'));
}

export const useUiStore = create<UiState>((set) => {
  const open = (selected: WorkTarget, selectedTaskId: string | null, readOnlyTask: boolean) => set((s) => ({
    selected, selectedTaskId, readOnlyTask, route: 'overview', hover: null,
    workbenchTab: selected === s.selected && selectedTaskId === s.selectedTaskId && readOnlyTask === s.readOnlyTask
      ? s.workbenchTab : null,
  }));
  return {
    route: 'overview', taskScope: 'all', selected: null, selectedTaskId: null, readOnlyTask: false, workbenchTab: null, decidingApprovals: [],
    hover: null, maximized: false, roster: false, quotaOpen: false,
    ...readPreferences(), timeValue: 0, visualZoom: 1, fitRevision: 0,
    select: (selected) => {
      const selectedTaskId = typeof selected === 'number'
        ? useEntityStore.getState().seats.find((seat) => seat.slotIndex === selected)?.taskId ?? null : null;
      open(selected, selectedTaskId, false);
    },
    selectTask: (selectedTaskId, readOnlyTask = false) => {
      const seat = activeSeatForTask(useEntityStore.getState().seats, selectedTaskId);
      open(readOnlyTask ? 'task' : seat?.slotIndex ?? 'task', selectedTaskId, readOnlyTask);
    },
    close: () => set({ selected: null, selectedTaskId: null, readOnlyTask: false, workbenchTab: null, maximized: false, hover: null }),
    navigate: (route, taskScope = 'all') => set({ route, taskScope, hover: null, quotaOpen: false }),
    toggleQuota: (next) => set((s) => ({ quotaOpen: next === undefined ? !s.quotaOpen : next, hover: null })),
    changeZoom: (steps) => set((s) => {
      const current = s.fit ? s.visualZoom : s.zoom;
      const next = steps > 0 ? zoomLevels.find((level) => level > current + .01)
        : [...zoomLevels].reverse().find((level) => level < current - .01);
      return next === undefined ? s : { fit: false, zoom: next };
    }),
    fitAll: () => set((s) => ({ fit: true, fitRevision: s.fitRevision + 1 })),
  };
});

useUiStore.subscribe(({ themeMode, quietVisuals, zoom, fit }, prev) => {
  if (themeMode === prev.themeMode && quietVisuals === prev.quietVisuals && zoom === prev.zoom && fit === prev.fit) return;
  try { localStorage.setItem(prefKey, JSON.stringify({ state: { themeMode, quietVisuals, zoom, fit } })); }
  catch { /* The in-memory preferences still apply. */ }
});

useUiStore.subscribe(({ selected, selectedTaskId, readOnlyTask, workbenchTab }, prev) => {
  if (selected === prev.selected && selectedTaskId === prev.selectedTaskId &&
      readOnlyTask === prev.readOnlyTask && workbenchTab === prev.workbenchTab) return;
  try {
    if (selected === null) {
      sessionStorage.removeItem(workbenchKey);
      return;
    }
    const { commander, seats } = useEntityStore.getState();
    const saved = selected === 'commander'
      ? { type: 'commander', agentId: commander?.agent.id ?? null, tab: workbenchTab }
      : { type: 'worker', taskId: selectedTaskId, seatId: seats.find((seat) => seat.slotIndex === selected)?.id ?? null,
        readOnly: readOnlyTask, tab: workbenchTab };
    sessionStorage.setItem(workbenchKey, JSON.stringify(saved));
  } catch { /* The workbench still works without session storage. */ }
});

useEntityStore.subscribe((snapshot, prev) => {
  if (!snapshot.hasSnapshot || snapshot.snapshotRevision === prev.snapshotRevision || useUiStore.getState().selected !== null) return;
  try {
    const stored = sessionStorage.getItem(workbenchKey);
    if (!stored) return;
    const saved = savedWorkbenchSchema.parse(JSON.parse(stored));
    const { commander, seats, tasks } = snapshot;
    if (saved.type === 'commander') {
      if (commander && (saved.agentId === null || commander.agent.id === saved.agentId)) {
        useUiStore.setState({ selected: 'commander', workbenchTab: saved.tab });
      } else sessionStorage.removeItem(workbenchKey);
      return;
    }
    const { taskId, seatId, readOnly, tab } = saved;
    if (taskId === null) {
      const seat = seats.find((item) => item.id === seatId);
      if (seat) useUiStore.setState({ selected: seat.slotIndex, workbenchTab: tab });
      else sessionStorage.removeItem(workbenchKey);
      return;
    }
    const restoreTask = () => {
      const seat = activeSeatForTask(useEntityStore.getState().seats, taskId);
      useUiStore.setState({ selected: readOnly ? 'task' : seat?.slotIndex ?? 'task',
        selectedTaskId: taskId, readOnlyTask: readOnly, workbenchTab: tab });
    };
    if (tasks.some((item) => item.id === taskId)) restoreTask();
    else if (useConnectionStore.getState().status === 'demo') sessionStorage.removeItem(workbenchKey);
    else {
      // The real snapshot only includes active tasks. Check the task endpoint for history.
      const stillPending = () => useUiStore.getState().selected === null &&
        useEntityStore.getState().snapshotRevision === snapshot.snapshotRevision && sessionStorage.getItem(workbenchKey) === stored;
      void client.task(taskId).then((task) => {
        if (!stillPending()) return;
        recordTask(task);
        restoreTask();
      }, (error: unknown) => {
        if (error instanceof ApiRequestError && error.status === 404 && stillPending()) sessionStorage.removeItem(workbenchKey);
      }).catch(() => { /* Session storage can become unavailable while the request is in flight. */ });
    }
  } catch { /* Ignore an unavailable or invalid saved workbench. */ }
});

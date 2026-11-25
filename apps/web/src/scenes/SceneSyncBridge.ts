import { useConnectionStore, useEntityStore, useEventStore } from '../stores/domain';
import { useUiStore } from '../stores/ui';
import type { CafeScene } from './CafeScene';

export function bindScene(scene: CafeScene) {
  scene.sync(useEntityStore.getState(), true);
  scene.syncUi(useUiStore.getState());
  scene.connection(useConnectionStore.getState().status);
  const unsubscribe = [
    useEntityStore.subscribe((s, prev) => scene.sync(s, prev.snapshotRevision !== s.snapshotRevision)),
    useEventStore.subscribe((s, prev) => {
      if (s.sceneEvents !== prev.sceneEvents || s.dispatchPulses !== prev.dispatchPulses)
        scene.activity(s.sceneEvents, s.dispatchPulses);
    }),
    useUiStore.subscribe((s, prev) => scene.syncUi(s, prev)),
    useConnectionStore.subscribe((s, prev) => {
      if (s.status !== prev.status || s.heartbeat !== prev.heartbeat) scene.connection(s.status);
    }),
  ];
  return () => unsubscribe.forEach((stop) => stop());
}

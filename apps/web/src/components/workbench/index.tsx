import { Maximize2, Minimize2, X } from 'lucide-react';
import { useUiStore, type WorkTarget } from '../../stores/ui';
import { CommanderWorkbench } from './CommanderWorkbench';
import { NoTask, WorkerWorkbench } from './WorkerWorkbench';

export function Workbench({ target }: { target: WorkTarget }) {
  const selectedTaskId = useUiStore((s) => s.selectedTaskId);
  const readOnly = useUiStore((s) => s.readOnlyTask);
  const max = useUiStore((s) => s.maximized);
  const { close } = useUiStore.getState();
  const commander = target === 'commander';
  const title = commander ? '店长工作台' : '工位工作台';
  return <aside className="workbench" aria-label={title}>
    <div className="drawer-top"><span>{title}</span>
      <div>
        <button className="maximize-workbench" type="button" title={max ? '恢复分屏' : '最大化'} aria-label={max ? '恢复分屏' : '最大化'}
          onClick={() => useUiStore.setState({ maximized: !max })}>{max ? <Minimize2 size={16} /> : <Maximize2 size={16} />}</button>
        <button type="button" title="关闭工作台" aria-label="关闭工作台" onClick={close}><X size={18} /></button>
      </div>
    </div>
    {commander ? <CommanderWorkbench /> : selectedTaskId
      ? <WorkerWorkbench key={selectedTaskId + String(readOnly)} taskId={selectedTaskId} readOnly={readOnly} />
      : <NoTask slot={typeof target === 'number' ? target : undefined} />}
  </aside>;
}

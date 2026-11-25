import type { ModelMetadata } from '@pixel-net-cafe/shared';
import { appearance, portrait } from '../scenes/assets/characters';

export function Avatar({ variant }: { variant?: string }) {
  return <img className="avatar" width="48" height="48" src={portrait(appearance(variant))} alt="" />;
}

export const efforts: Record<string, string> = {
  none: '无', minimal: '极低', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最高', ultra: '超高',
};
const effortLabel = (value: string | null) => value ? efforts[value] ?? value : '未填报';

export function ModelLine({ model, full = false, observed = false }: { model: ModelMetadata; full?: boolean; observed?: boolean }) {
  return <div className={'model-info' + (full ? ' model-fields' : '')}>
    <span><small>请求模型</small> <code>{model.requestedModel ?? '未填报'}</code></span>
    {observed && model.verification === 'confirmed' && <span><small>已确认</small> <code>{model.actualModel}</code>
      {model.actualReasoningEffort && ' · ' + effortLabel(model.actualReasoningEffort)}</span>}
    {(full || model.requestedReasoningEffort) &&
      <span><small>推理强度</small> {effortLabel(model.requestedReasoningEffort)}</span>}
  </div>;
}

export function GoalProgress({ current, total, complete }: { current: number; total: number; complete: boolean }) {
  return <div className={'goal-progress' + (complete ? ' completed' : '')}>
    <progress max={Math.max(1, total)} value={Math.min(total, current)} aria-label="子任务进度" /><b>{current}/{total}</b>
  </div>;
}

import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import type { Agent, ModelMetadata, Task } from '@pixel-net-cafe/shared';
import { resetLiveState, useEntityStore } from '../../stores/domain';
import { ModelLine } from '../Workbench';
import { CommanderWorkbench } from './CommanderWorkbench';

vi.mock('../../stores/domain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../stores/domain')>();
  const store = actual.useEntityStore;
  return { ...actual, useEntityStore: Object.assign(
    (select: (state: ReturnType<typeof store.getState>) => unknown) => select(store.getState()), store,
  ) };
});

vi.mock('../../scenes/assets/characters', () => ({
  appearance: (v:string) => v, portrait: (v:string) => '/portraits/' + v,
}));

const model: ModelMetadata = {
  requestedModel: 'Gemini 4 Neon', requestedReasoningEffort: 'high',
  actualModel: 'routed-model', actualReasoningEffort: 'low', verification: 'confirmed', lastVerifiedAt: 123,
};

afterEach(resetLiveState);

it('renders the GPT portrait and verified model for a Codex commander', () => {
  const agent: Agent = { id:'gpt',name:'夜班老板',role:'commander',provider:'codex',status:'running',avatarVariant:'commander_gpt',
    currentSessionId:'gpt-session',currentTaskId:null,modelMetadata:model,createdAt:1,updatedAt:1 };
  useEntityStore.setState({ commander:{ agent,goal:{currentGoal:'同步工具记录',completedSubtasks:0,totalSubtasks:1,updatedAt:1,history:[]} } });
  const html = renderToStaticMarkup(<CommanderWorkbench />);
  expect(html).toContain('/portraits/commander_gpt');
  expect(html).toContain('routed-model');
  expect(html).toContain('同步工具记录');
});

it.each([true, false])('renders only requested model fields (full=%s)', (full) => {
  const html = renderToStaticMarkup(<ModelLine model={model} full={full} />);
  expect(html).toContain('<small>请求模型</small> <code>Gemini 4 Neon</code>');
  expect(html).toContain('<small>推理强度</small> 高');
  expect(html).not.toMatch(/实际|未知|未确认|核验|路由|routed-model|<svg/);
});

it('shows unreported requests and omits a missing effort in compact mode', () => {
  const unreported: ModelMetadata = { requestedModel: null, requestedReasoningEffort: null,
    actualModel: null, actualReasoningEffort: null, verification: 'unknown', lastVerifiedAt: null };
  const full = renderToStaticMarkup(<ModelLine model={unreported} full />);
  const compact = renderToStaticMarkup(<ModelLine model={unreported} />);
  expect(full).toContain('<small>推理强度</small> 未填报');
  expect(compact).toContain('<small>请求模型</small> <code>未填报</code>');
  expect(compact).not.toMatch(/推理强度|实际|未知|未确认/);
});

it('sorts seated workers first and keeps failed tasks in the task tree after their workers leave', () => {
  const worker = (id: string, name: string, currentTaskId: string | null): Agent => ({
    id, name, currentTaskId, role: 'worker', provider: 'codex', status: currentTaskId ? 'running' : 'idle',
    currentSessionId: null, modelMetadata: model, avatarVariant: 'dragon_violet', createdAt: 1, updatedAt: 1,
  });
  const commander: Agent = { ...worker('commander', '店长', null), role: 'commander', provider: 'gemini' };
  const task = (id: string, title: string, workerId: string, status: Task['status']): Task => ({
    id, title, workerId, status, commanderId: commander.id, sessionId: null, parentTaskId: null,
    description: '', priority: 50, worktreePath: null, branchName: null, errorMessage: null,
    createdAt: 1, startedAt: 1, completedAt: status === 'failed' ? 2 : null,
  });
  const failed = task('failed', '此前失败的任务', 'old', 'failed');
  const overflow = task('overflow', '超额任务', 'overflow-worker', 'running');
  const seated = task('seated', '在席任务', 'seat-2-worker', 'running');
  useEntityStore.setState({
    commander: { agent: commander, goal: { currentGoal: '调度测试', completedSubtasks: 0, totalSubtasks: 3, updatedAt: 1, history: [] } },
    agents: [commander, worker('overflow-worker', '超额运行成员', overflow.id), worker('old', '失败遗留成员', failed.id),
      worker('seat-2-worker', '在席成员乙', seated.id), worker('idle', '空闲历史成员', null), worker('seat-1-worker', '在席成员甲', null)],
    tasks: [failed, overflow, seated],
    seats: [
      { id: 'seat-2', slotIndex: 1, status: 'active', agentId: 'seat-2-worker', taskId: seated.id, updatedAt: 1 },
      { id: 'seat-1', slotIndex: 0, status: 'allocated', agentId: 'seat-1-worker', taskId: null, updatedAt: 1 },
    ],
  });
  const html = renderToStaticMarkup(<CommanderWorkbench />);
  expect(html).toContain('在席工位 <span>2</span>');
  expect(html).toMatch(/class="worker-grid">.*在席成员甲.*在席成员乙.*超额运行成员 <small>未占席位<\/small>/);
  expect(html).not.toMatch(/全部成员|失败遗留成员|空闲历史成员|当前无在席工位/);
  expect(html).toMatch(/任务层级.*此前失败的任务/);

  useEntityStore.setState({ seats: [], tasks: [failed] });
  const empty = renderToStaticMarkup(<CommanderWorkbench />);
  expect(empty).toContain('当前无在席工位。');
  expect(empty).not.toContain('worker-card');
  expect(empty).toMatch(/任务层级.*此前失败的任务/);
});

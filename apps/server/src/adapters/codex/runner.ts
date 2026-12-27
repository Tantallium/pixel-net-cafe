import { spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { workspace, worktreePath } from '../../security/policy.js';
import type { Config } from '@pixel-net-cafe/config';
import { unavailable } from '../../errors.js';
import { handleAction, instructions, permissions } from './actions.js';
import { TurnEvents } from './events.js';
import type { WorkerContext, WorkerRunner } from './index.js';
import { childEnvironment, runSupervised, turnArgs, stopTree } from './process.js';

// One CLI turn can contain several provider requests. Only the next local continuation
// is gated here. Never stop an in-flight tool or auto-resume without a decision.
class ContinuationBudget {
  private turns = 0;
  private tokens = 0;
  private repeats = 0;
  private last?: { action:string; result:string };
  constructor(private config: Config) {}
  async check(ctx: WorkerContext, events: TurnEvents, result: string | null, steered: boolean) {
    const {workerTurnBudget,workerInputTokenBudget,workerRepeatLimit} = this.config;
    this.turns++;
    this.tokens += events.inputTokens ?? 0;
    const action = events.lastMessage;
    if (result !== null && !steered && workerRepeatLimit) {
      this.repeats = this.last?.action === action && this.last.result === result ? this.repeats + 1 : 1;
      this.last = { action,result };
    } else { this.last = undefined; this.repeats = 0; }
    const reasons: string[] = [];
    if (workerTurnBudget && this.turns >= workerTurnBudget) reasons.push('已执行 ' + this.turns + ' 轮 CLI');
    if (workerInputTokenBudget && this.tokens >= workerInputTokenBudget) reasons.push('已报告输入 ' + this.tokens + ' Token（含缓存）');
    if (workerRepeatLimit && this.repeats >= workerRepeatLimit) reasons.push('连续 ' + this.repeats + ' 次操作和返回内容完全相同');
    if (!reasons.length) return;
    const approval = await ctx.approval({ category:'other', reasonCode:'worker_budget', title:'是否继续工作代理任务',
      commandOrPath:'Codex CLI resume', summary:reasons.join('，') + '。批准后在同一会话继续，重新计算本阶段预算。' });
    if (approval.status !== 'approved') throw new Error('工作代理继续执行未获批准');
    this.turns = this.tokens = this.repeats = 0;
    this.last = undefined;
    await ctx.ready();
  }
}

export class CodexCliWorkerRunner implements WorkerRunner {
  constructor(private config: Config) {}
  checkAvailable() {
    const c = this.config;
    if ((c.codexEntry ? !existsSync(c.codexEntry) : spawnSync('codex', ['--version'], { windowsHide: true, env: childEnvironment() }).status !== 0) ||
      (process.platform === 'win32' && c.windowsDesktop && (!c.desktopLauncher || !existsSync(c.desktopLauncher)))) throw unavailable('Codex CLI');
  }
  start(ctx: WorkerContext) {
    const c = this.config;
    const resolveCwd = () => ctx.task.worktreePath
      ? workspace(worktreePath(c.dataDir, ctx.task.id, ctx.task.worktreePath), ctx.options.subdirectory || '.')
      : realpathSync.native(ctx.options.workspacePath);
    const cwd = resolveCwd();
    const entry = c.codexEntry ?? 'codex';
    const js = /\.[cm]?js$/i.test(entry);
    const controller = new AbortController();
    let active: ChildProcess | undefined;
    let external = ctx.session.externalSessionId;
    const steers: string[] = [];
    const run = (exe: string, args: string[], input: string, events?: TurnEvents) => {
      controller.signal.throwIfAborted();
      if (resolveCwd() !== cwd) throw new Error('任务工作目录已变化');
      return runSupervised(c, cwd, exe, args, input, exe === (js ? process.execPath : entry),
        child => { active = child; }, payload => ctx.event('status_change', payload), events);
    };
    const cli = (args: string[], input = '', events?: TurnEvents) =>
      run(js ? process.execPath : entry, js ? [entry, ...args] : args, input, events);
    const done = (async () => {
      const budget = new ContinuationBudget(c);
      let previous: TurnEvents['snapshot'];
      let prompt: string | undefined = ctx.task.title + '\n' + ctx.task.description + '\n' + instructions;
      while (prompt !== undefined) {
        const events = new TurnEvents(ctx,{meter:ctx.meter,resumed:external,previous});
        ctx.modelPending();
        const args = turnArgs(c, cwd, ctx.options.requestedModel, ctx.options.requestedReasoningEffort, external);
        await cli(args, prompt, events);
        previous = events.snapshot;
        external = events.session ?? external;
        if (!external) throw new Error('Codex 缺少外部会话编号');
        await ctx.ready();
        controller.signal.throwIfAborted();
        if (resolveCwd() !== cwd) throw new Error('任务工作目录已变化');
        const result = await handleAction(events.lastMessage, ctx, cwd, controller.signal,
          (exe, argv) => run(exe, argv, ''), argv => cli([...permissions, 'sandbox','--', ...argv]));
        if (result !== null || steers.length) {
          controller.signal.throwIfAborted();
          await budget.check(ctx, events, result, !!steers.length);
          controller.signal.throwIfAborted();
        }
        if (result !== null) steers.unshift('后端执行结果\n' + result);
        prompt = steers.length ? steers.splice(0).join('\n') : undefined;
      }
    })();
    return { done, steer(instruction: string) { steers.push(instruction); },
      async interrupt() { controller.abort(); if (active) await stopTree(active); } };
  }
}

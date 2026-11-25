import type { ChildProcess } from 'node:child_process';
import type { Config } from '@pixel-net-cafe/config';
import type { AgentManager } from '../../agents/index.js';
import { ApiError } from '../../errors.js';
import type { EventEngine } from '../../events/index.js';
import { definitions } from '../../mcp/tools.js';
import { workspace } from '../../security/policy.js';
import { redact } from '../../security/redact.js';
import type { SnapshotService } from '../../routes/snapshot.js';
import type { TaskStore } from '../../tasks/store.js';
import type { CommanderAdapter } from '../gemini/index.js';
import { CodexOutputLimitError, TurnEvents } from './events.js';
import { runSupervised, stopTree, turnArgs } from './process.js';

export type PendingFirstCommand = { roomId: string; workspace: string; startedAt: number; observedThread?: string };

export class CodexCliCommander implements CommanderAdapter {
  private busy = false;
  private executingThreadId: string | null = null;
  get activeThreadId() { return this.executingThreadId; }
  constructor(private config: Config, private store: TaskStore, private agents: AgentManager,
    private events: EventEngine, private snapshot: SnapshotService, private pending: Map<string, PendingFirstCommand>, private claimThread: (threadId: string, receipt: string) => void) {}
  async command(...[input, tools, signal]: Parameters<CommanderAdapter['command']>) {
    if (this.busy) throw new ApiError(409, 'CONFLICT', '店长正在处理另一条指令');
    const { commanderId, commanderSessionId } = this.events.room;
    const cwd = workspace(this.store.settings().defaultWorkspace, input.workspacePath ?? '.');
    const external = this.store.session(commanderSessionId).externalSessionId;
    const metadata = this.agents.get(commanderId).modelMetadata;
    const args = turnArgs(this.config, cwd, metadata.requestedModel ?? this.config.defaultWorkerModel,
      metadata.requestedReasoningEffort ?? this.config.defaultWorkerReasoningEffort, external);
    const entry = this.config.codexEntry ?? 'codex';
    const js = /\.[cm]?js$/i.test(entry);
    const timeout = AbortSignal.timeout(120000);
    const cancellation = signal ? AbortSignal.any([timeout, signal]) : timeout;
    let child: ChildProcess | undefined;
    const stop = () => { if (child) void stopTree(child).catch(() => {}); };
    cancellation.throwIfAborted();
    this.busy = true;
    this.executingThreadId = external;
    let receipt: string | undefined;
    try {
      cancellation.addEventListener('abort', stop, { once: true });
      this.agents.holdCommander('codex-command');
      this.agents.setModel(commanderId, commanderSessionId, null, { ...metadata, actualModel: null,
        actualReasoningEffort: null, verification: 'pending', lastVerifiedAt: null });
      const instruction = this.events.append({ type: 'message', payload: { role: 'owner', text: input.instruction } });
      receipt = instruction.id;
      if (!external) this.pending.set(receipt, { roomId: this.store.roomId, workspace: cwd, startedAt: instruction.timestamp });
      const turn = new TurnEvents({
        event: (type, payload, rawPayload) => this.events.append({ source: 'codex', type,
          payload: type === 'message' ? { ...(payload as object), commandId: instruction.id } : payload, rawPayload }),
        externalSession: id => {
          this.events.atomic(() => {
            this.claimThread(id, instruction.id);
            this.executingThreadId = id;
            this.events.append({ type: 'status_change', payload: { session: this.store.session(commanderSessionId) } });
          });
        },
        verifiedModel: (model, effort) => this.agents.setCommanderModel(model?.trim() || this.agents.get(commanderId).modelMetadata.actualModel, effort?.trim() || null),
        progress: report => this.events.append({ source: 'codex', type: 'progress', payload: report }),
      });
      const prompt = JSON.stringify({ netCafeCommandId: instruction.id, instruction: input.instruction, goal: this.snapshot.goal(), tools: definitions,
        format: '回复文字，或返回单一 JSON 对象 {"tool":工具名,"arguments":参数} 交给后端执行。' });
      await runSupervised(this.config, cwd, js ? process.execPath : entry, js ? [entry, ...args] : args,
        prompt, true, proc => { child = proc; }, payload => this.events.append({ source: 'codex', type: 'status_change', payload }), turn);
      cancellation.throwIfAborted();
      if (!turn.lastMessage.trim() || !turn.session) throw new Error('Codex 缺少回复或会话编号');
      let action;
      try { action = JSON.parse(turn.lastMessage); } catch { /* Plain text reply. */ }
      const result = typeof action?.tool === 'string' && tools ? await tools.call(action.tool, action.arguments) : undefined;
      return redact({ status: 'available', response: turn.lastMessage, sessionId: turn.session, result,
        workers: this.agents.list().filter(a => a.role === 'worker') });
    } catch (err) {
      this.events.append({ type: 'error', source: 'codex', payload: { message: String(err) } });
      if (err instanceof ApiError) throw err;
      throw new ApiError(503, 'RUNTIME_UNAVAILABLE', err instanceof CodexOutputLimitError ? err.message : 'Codex 指令失败');
    } finally {
      if (receipt) this.pending.delete(receipt);
      cancellation.removeEventListener('abort', stop);
      this.executingThreadId = null;
      if (this.agents.get(commanderId).modelMetadata.verification === 'pending') this.agents.setCommanderModel(null, null);
      this.agents.releaseCommander('codex-command');
      this.busy = false;
    }
  }
}

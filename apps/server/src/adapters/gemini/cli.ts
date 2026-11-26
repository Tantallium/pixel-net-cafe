import { fork } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq, rooms } from '@pixel-net-cafe/database';
import { DEFAULT_COMMANDER_MODEL, type Config } from '@pixel-net-cafe/config';
import type { EventEngine } from '../../events/index.js';
import type { AgentManager } from '../../agents/index.js';
import type { SnapshotService } from '../../routes/snapshot.js';
import { workspace } from '../../security/policy.js';
import { redact } from '../../security/redact.js';
import { ApiError, unavailable } from '../../errors.js';
import type { TaskStore } from '../../tasks/store.js';
import type { CommanderAdapter } from './index.js';
import { childEnvironment } from '../codex/process.js';
import { definitions } from '../../mcp/tools.js';

const reportedText = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : null;

export async function runGemini(exe: string, args: string[], cwd: string, prompt: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const supervisor = new URL('../../../scripts/worker-supervisor.mjs', import.meta.url);
  const proc = fork(supervisor, [], { cwd, env: childEnvironment(), silent: true, windowsHide: true, execArgv: [] });
  return new Promise<string>((resolve, reject) => {
    let failure: Error | undefined;
    function stop(error: Error) {
      if (failure) return;
      failure = error;
      if (proc.connected) proc.send({ stop: true }, err => { if (err && proc.connected) proc.disconnect(); });
    }
    const abort = () => stop(new Error('Gemini command cancelled or timed out'));
    signal.addEventListener('abort', abort, { once: true });
    const output: Buffer[] = [];
    let stdoutBytes = 0, stderrBytes = 0;
    const limit = 4 * 1024 * 1024;
    proc.stdout!.on('data', (data: Buffer) => {
      stdoutBytes += data.length;
      if (stdoutBytes > limit) stop(new Error('Gemini stdout exceeded 4 MiB'));
      else output.push(data);
    });
    proc.stderr!.on('data', (data: Buffer) => {
      stderrBytes += data.length;
      if (stderrBytes > limit) stop(new Error('Gemini stderr exceeded 4 MiB'));
    });
    proc.once('error', stop);
    proc.once('close', code => {
      signal.removeEventListener('abort', abort);
      if (failure || code !== 0) reject(failure ?? new Error('Gemini exit ' + code));
      else resolve(Buffer.concat(output).toString('utf8'));
    });
    proc.send({ exe, args }, err => { if (err) stop(err); });
    proc.stdin!.on('error', err => { if ((err as NodeJS.ErrnoException).code !== 'EPIPE') stop(err); });
    proc.stdin!.end(prompt);
  });
}

export class GeminiCliCommander implements CommanderAdapter {
  private busy = false;
  constructor(private config: Config, private store: TaskStore, private agents: AgentManager, private events: EventEngine, private snapshot: SnapshotService, private claimThread: (id: string) => void) {}
  async command(input: Parameters<CommanderAdapter['command']>[0], tools?: Parameters<CommanderAdapter['command']>[1], signal?: AbortSignal) {
    const { commanderId, commanderSessionId: commanderSession } = this.events.room;
    const root = this.store.settings().defaultWorkspace;
    const cwd = workspace(root, input.workspacePath ?? '.');
    const entry = this.config.geminiEntry ?? (process.platform === 'win32' ? resolve(process.env.APPDATA ?? '.', 'npm/node_modules/@google/gemini-cli/dist/index.js') : 'gemini');
    if (this.busy) throw new ApiError(409,'CONFLICT','店长正在处理另一条指令');
    const room = this.store.db.orm.select().from(rooms).where(eq(rooms.id, this.store.roomId)).get()!;
    const configured = reportedText(room.model ?? this.config.defaultCommanderModel);
    const model = configured === DEFAULT_COMMANDER_MODEL ? null : configured;
    this.busy = true;
    try {
      this.events.atomic(() => {
        this.agents.setModel(commanderId, commanderSession, null, { requestedModel: model, requestedReasoningEffort: null,
          actualModel: null, actualReasoningEffort: null, verification: 'unknown', lastVerifiedAt: null });
        this.agents.holdCommander('gemini-command');
        this.events.append({ type: 'message', payload: { role: 'owner', text: input.instruction } });
      });
      if (entry !== 'gemini' && !existsSync(entry)) throw unavailable('Gemini CLI');
      const previous = this.store.session(commanderSession).externalSessionId;
      const policy = fileURLToPath(new URL('../../../scripts/commander-policy.toml', import.meta.url));
      const workers = this.snapshot.read().agents.filter(a => a.role === 'worker');
      const prompt = JSON.stringify({ instruction: input.instruction, workers, goal: this.snapshot.goal(),
        tools: definitions, format: '回复文字，或返回单一 JSON 对象 {"tool":工具名,"arguments":参数} 交给后端执行。' });
      const js = /\.[cm]?js$/i.test(entry);
      const args = [...(js ? [entry] : []), '--output-format','json','--admin-policy',policy,
        ...(model ? ['--model', model] : []), ...(previous ? ['--resume',previous] : []), '--prompt','根据标准输入的任务进行调度。'];
      const timeout = AbortSignal.timeout(120000);
      const output = await runGemini(js ? process.execPath : entry, args, cwd, prompt, signal ? AbortSignal.any([signal, timeout]) : timeout);
      signal?.throwIfAborted();
      const reply = JSON.parse(output);
      if (reply.error || typeof reply.response !== 'string' || !reply.response.trim()) throw unavailable('Gemini response');
      const external = typeof reply.session_id === 'string' && reply.session_id && !reply.session_id.startsWith('-') ? reply.session_id : null;
      const actualModel = reportedText(reply.actual_model ?? reply.actualModel);
      const actualEffort = reportedText(reply.actual_reasoning_effort ?? reply.actualReasoningEffort);
      this.events.atomic(() => {
        this.agents.setCommanderModel(actualModel, actualEffort);
        if (external && external !== previous) {
          this.claimThread(external);
          this.events.append({ source: 'gemini', type: 'status_change', payload: { session: this.store.session(commanderSession) } });
        }
        this.events.append({ source: 'gemini', type: 'message', payload: { text: reply.response, externalSessionId: external } });
      });
      let action;
      try { action = JSON.parse(reply.response); } catch { /* A text response has no tool call. */ }
      const result = typeof action?.tool === 'string' && tools ? await tools.call(action.tool, action.arguments) : undefined;
      return redact({ status: 'available', response: reply.response, sessionId: external ?? 'unavailable', result,
        workers: this.snapshot.read().agents.filter(a => a.role === 'worker') });
    } catch (err) {
      this.events.append({ source: 'gemini', type: 'error', payload: { message: String(err) } });
      if (err instanceof ApiError) throw err;
      throw new ApiError(503, 'RUNTIME_UNAVAILABLE', 'Gemini unavailable: ' + String(err));
    } finally {
      this.busy = false;
      this.agents.releaseCommander('gemini-command');
    }
  }
}

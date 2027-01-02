import { ProgressReportSchema } from '@pixel-net-cafe/protocol';
import type { WorkerContext } from './index.js';
import { redact, redactText } from '../../security/redact.js';
import { cliMeters, matchMeter, threadDelta, type MeterSource } from '../../usage/cli.js';
import { counts, type Counts } from '../../usage/index.js';

const progress = ProgressReportSchema.omit({ taskId: true, agentId: true, updatedAt: true });
const maxLineBytes = 512 * 1024;
const maxStdoutBytes = 4 * 1024 * 1024;
const maxEvents = 1024;
export class CodexOutputLimitError extends Error {}

export class TurnEvents {
  private stdoutBytes = 0;
  private eventCount = 0;
  private bufferedBytes = 0;
  private readonly buffer = Buffer.allocUnsafe(maxLineBytes);
  completed = false;
  inputTokens?: number;
  failure: string | null = null;
  lastMessage = '';
  session: string | null = null;
  private readonly started = Date.now();
  private turnId?: string;
  private receipt?: { usage: unknown; turn_id?: string; at: number; raw: unknown };
  snapshot?: Counts;
  constructor(private ctx: Pick<WorkerContext, 'event' | 'externalSession' | 'verifiedModel' | 'progress'>,
    private cli?: { meter?: MeterSource; resumed: string | null; previous?: Counts }) {}
  async finishReceipt() {
    const data = this.receipt;
    if (!data || !this.cli || !this.session) return;
    this.receipt = undefined;
    const {meter,resumed,previous} = this.cli;
    const rows = meter ? await cliMeters(meter,this.session) : [];
    const match = matchMeter(rows,data.usage,this.started,data.at,data.turn_id);
    this.snapshot = counts(data.usage);
    const usage = match?.usage ?? (resumed === this.session ? threadDelta(data.usage,previous) : this.snapshot);
    this.inputTokens = usage.input_tokens;
    this.ctx.event('status_change',{runtime:'turn.completed', ...(match ?? {
      usageScope:'thread', resumed:resumed === this.session, turnId:data.turn_id,
      ...(this.inputTokens === undefined && { inputUsageUnknown:true }),
    })},data.raw);
  }
  write(chunk: Buffer) {
    this.stdoutBytes += chunk.length;
    if (this.stdoutBytes > maxStdoutBytes) throw new CodexOutputLimitError('Codex stdout 超过 4 MiB');
    let start = 0;
    for (let end = 0; end <= chunk.length; end++) {
      if (end < chunk.length && chunk[end] !== 10 && chunk[end] !== 13) continue;
      const length = end - start;
      if (this.bufferedBytes + length > maxLineBytes) throw new CodexOutputLimitError('Codex JSONL 单行超过 512 KiB');
      if (length) {
        chunk.copy(this.buffer, this.bufferedBytes, start, end);
        this.bufferedBytes += length;
      }
      if (end < chunk.length) this.flushLine();
      start = end + 1;
    }
  }
  flushLine() {
    if (!this.bufferedBytes) return;
    const line = this.buffer.toString('utf8', 0, this.bufferedBytes);
    this.bufferedBytes = 0;
    this.line(line);
  }
  line(line: string) {
    if (!line.trim()) return;
    if (++this.eventCount > maxEvents) throw new CodexOutputLimitError('Codex 单轮超过 1024 条事件');
    const e = JSON.parse(line);
    if (!e || typeof e.type !== 'string') throw new Error('Codex JSONL 事件缺少 type');
    const ctx = this.ctx, item = e.item;
    switch (e.type) {
      case 'thread.started':
        if (typeof e.thread_id !== 'string' || !e.thread_id || e.thread_id.startsWith('-')) throw new Error('Codex 缺少会话编号');
        this.session = e.thread_id;
        ctx.externalSession(e.thread_id);
        ctx.event('status_change', { runtime: e.type, externalSessionId: e.thread_id }, e);
        break;
      case 'model.confirmed': case 'model.changed': case 'model/rerouted': case 'turn.started': case 'turn.completed': {
        const model = e.actual_model ?? e.actualModel ?? (e.type === 'model/rerouted' ? e.toModel ?? e.params?.toModel
          : e.type.startsWith('model.') ? e.model : undefined);
        const effort = e.actual_reasoning_effort ?? e.actualReasoningEffort;
        if (typeof model === 'string' || typeof effort === 'string') {
          ctx.verifiedModel(typeof model === 'string' ? model : null, typeof effort === 'string' ? effort : undefined, e);
        }
        if (e.type === 'turn.started') this.turnId = e.turn_id ?? e.turn?.id;
        if (e.type === 'turn.completed') {
          this.completed = true;
          if (this.cli && this.session && e.usage) {
            this.receipt = { usage:e.usage, turn_id:e.turn_id ?? e.turn?.id ?? this.turnId, at:Date.now(), raw:e };
            break;
          }
          const count = e.usage?.input_tokens;
          if (Number.isSafeInteger(count) && count >= 0) this.inputTokens = count;
        }
        if (e.type.startsWith('turn.')) ctx.event('status_change', { runtime: e.type }, e);
        break;
      }
      case 'progress':
        ctx.progress(progress.parse(redact(e.report ?? e.payload)), e);
        break;
      case 'turn.failed': case 'error': {
        const message = String(e.error?.message ?? e.message ?? e.type);
        if (e.type === 'turn.failed') this.failure = redactText(message);
        ctx.event('error', { message }, e);
        break;
      }
      case 'item.started': case 'item.updated': case 'item.completed': {
        if (!item || item.type === 'reasoning') break;
        const done = e.type === 'item.completed';
        if (item.type === 'agent_message' && done && typeof item.text === 'string') {
          this.lastMessage = item.text;
          ctx.event('message', { text: item.text, externalSessionId: this.session,
            ...(typeof item.id === 'string' && { itemId: item.id }) }, e);
        } else if (item.type === 'file_change' && done) ctx.event('file_change', { changes: item.changes }, e);
        else if (item.type === 'todo_list' || item.type === 'plan') ctx.event('plan_update', { items: item.items ?? item.plan }, e);
        else if (item.type === 'error') ctx.event('error', { message: item.message }, e);
        else if (['command_execution','mcp_tool_call','web_search','collab_tool_call'].includes(item.type) && e.type !== 'item.updated')
          ctx.event(done ? 'tool_end' : 'tool_start', { name: item.tool ?? item.type, ...item }, e);
        break;
      }
    }
  }
}

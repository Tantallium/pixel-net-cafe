import { randomUUID } from 'node:crypto';
import { DEFAULT_COMMANDER_MODEL, DEFAULT_COMMANDER_REASONING_EFFORT, type Config } from '@pixel-net-cafe/config';
import { agents, and, eq, sessions, type CafeDatabase, type DispatchOptions } from '@pixel-net-cafe/database';
import { WORKER_AVATAR_VARIANTS, type Agent, type ModelMetadata } from '@pixel-net-cafe/shared';
import { EventEngine } from '../events/index.js';
import { required } from '../errors.js';

function requested(model: string | null, effort: string | null): ModelMetadata {
  return { requestedModel: model, requestedReasoningEffort: effort, actualModel: null,
    actualReasoningEffort: null, verification: model ? 'pending' : 'unknown', lastVerifiedAt: null };
}

export class AgentManager {
  private commanderLeases = new Set<string>();
  private pendingLeases = new WeakMap<object, Set<string>>();
  constructor(private db: CafeDatabase, private events: EventEngine) {}
  initialize({
    defaultCommanderModel = DEFAULT_COMMANDER_MODEL,
    defaultCommanderReasoningEffort = DEFAULT_COMMANDER_REASONING_EFFORT,
  }: Partial<Pick<Config, 'defaultCommanderModel' | 'defaultCommanderReasoningEffort'>> = {}) {
    const { commanderId, commanderSessionId: commanderSession, id: roomId, provider } = this.events.room;
    this.commanderLeases.clear();
    const now = Date.now();
    this.db.orm.insert(agents).values({ roomId, id: commanderId, name: provider === 'codex' ? 'GPT Commander' : 'Gemini Commander', role: 'commander',
      provider, status: 'idle', avatarVariant: provider === 'codex' ? 'commander_gpt' : 'commander_catgirl',
      modelMetadata: { ...requested(defaultCommanderModel, defaultCommanderReasoningEffort), verification: 'unknown' },
      createdAt: now, updatedAt: now }).onConflictDoNothing().run();
    this.db.orm.insert(sessions).values({ roomId, id: commanderSession, agentId: commanderId, title: '店长调度',
      status: 'active', createdAt: now, updatedAt: now }).onConflictDoNothing().run();
    const { modelMetadata } = this.get(commanderId);
    this.db.orm.update(agents).set({ currentSessionId: commanderSession, modelMetadata: {
      ...modelMetadata,
      requestedModel: modelMetadata.requestedModel ?? defaultCommanderModel,
      requestedReasoningEffort: modelMetadata.requestedReasoningEffort ?? defaultCommanderReasoningEffort,
    } }).where(eq(agents.id, commanderId)).run();
  }
  private updateLeases(change: (leases: Set<string>) => void, source: 'gemini' | 'codex' | 'backend') {
    return this.events.atomic(() => {
      const key = this.events.transactionKey!;
      let leases = this.pendingLeases.get(key);
      if (!leases) {
        const staged = new Set(this.commanderLeases);
        this.pendingLeases.set(key, staged);
        this.events.afterCommit(() => { this.commanderLeases = staged; });
        leases = staged;
      }
      change(leases);
      const status = leases.size === 1 && leases.has('codex-backtrack') ? 'starting' : leases.size ? 'running' : 'idle';
      return this.setCommanderStatus(status, source);
    });
  }
  holdCommander(lease: string, source: 'gemini' | 'codex' | 'backend' = this.events.room.provider) {
    return this.updateLeases(leases => leases.add(lease), source);
  }
  releaseCommander(lease: string, source: 'gemini' | 'codex' | 'backend' = this.events.room.provider) {
    return this.updateLeases(leases => leases.delete(lease), source);
  }
  resetCommander(queuedTaskIds: readonly string[]) {
    return this.updateLeases(leases => {
      leases.clear();
      for (const id of queuedTaskIds) leases.add('task:' + id);
    }, 'backend');
  }
  private setCommanderStatus(status: Agent['status'], source: 'gemini' | 'codex' | 'backend') {
    return this.events.atomic(() => {
      const { commanderId, commanderSessionId: commanderSession } = this.events.room;
      const current = this.get(commanderId);
      if (current.status === status) return current;
      const updated = this.db.orm.update(agents).set({ status, updatedAt: Date.now() })
        .where(eq(agents.id, commanderId)).returning().get();
      this.events.append({ agentId: commanderId, sessionId: commanderSession, source,
        type: 'status_change', payload: { agent: updated } });
      return updated;
    });
  }
  get(id: string) {
    return required(this.db.orm.select().from(agents).where(and(eq(agents.id, id), eq(agents.roomId, this.events.room.id))).get(), 'Agent');
  }
  list() { return this.db.orm.select().from(agents).where(eq(agents.roomId, this.events.room.id)).all(); }
  acquire(options: DispatchOptions): Agent {
    const workers = this.list().filter(a => a.role === 'worker');
    const existing = options.workerId ? this.get(options.workerId) : workers.find(a => !a.currentTaskId);
    if (existing) return existing;
    const ordinal = workers.length;
    return this.db.orm.insert(agents).values({ roomId: this.events.room.id, id: randomUUID(), name: 'Codex Worker ' + (ordinal + 1),
      role: 'worker', provider: 'codex', status: 'idle', avatarVariant: WORKER_AVATAR_VARIANTS[ordinal % WORKER_AVATAR_VARIANTS.length],
      modelMetadata: requested(null, null), createdAt: Date.now(), updatedAt: Date.now() }).returning().get();
  }
  setModel(agentId: string, sessionId: string, taskId: string | null, metadata: ModelMetadata, rawPayload?: unknown) {
    const previous = this.get(agentId).modelMetadata;
    if ((Object.keys(metadata) as (keyof ModelMetadata)[]).every(k => metadata[k] === previous[k])) return;
    const scope = taskId === null ? eq(agents.id, this.events.room.commanderId) : eq(agents.currentTaskId, taskId);
    const { changes } = this.db.orm.update(agents).set({ modelMetadata: metadata, updatedAt: Date.now() })
      .where(and(eq(agents.id, agentId), scope)).run();
    if (changes) this.events.append({ agentId, sessionId, taskId, source: taskId === null ? this.events.room.provider : rawPayload ? 'codex' : 'backend',
      type: 'model_change', payload: { previous, modelMetadata: metadata }, rawPayload });
  }
  setCommanderModel(actualModel: string | null, actualReasoningEffort: string | null) {
    const { commanderId, commanderSessionId: commanderSession } = this.events.room;
    const previous = this.get(commanderId).modelMetadata;
    if (actualModel === previous.actualModel && actualReasoningEffort === previous.actualReasoningEffort && previous.verification !== 'pending') return;
    this.setModel(commanderId, commanderSession, null, {
      ...previous, actualModel, actualReasoningEffort,
      verification: actualModel ? 'confirmed' : 'unknown', lastVerifiedAt: actualModel ? Date.now() : null,
    });
  }
  setCommanderRequestedModel(requestedModel: string | null | undefined, requestedReasoningEffort: string | null | undefined) {
    const { commanderId, commanderSessionId: commanderSession } = this.events.room;
    const previous = this.get(commanderId).modelMetadata;
    this.setModel(commanderId, commanderSession, null, {
      ...previous,
      requestedModel: requestedModel ?? previous.requestedModel,
      requestedReasoningEffort: requestedReasoningEffort ?? previous.requestedReasoningEffort,
    });
  }
  requestModel(agentId: string, sessionId: string, taskId: string, options: DispatchOptions) {
    this.setModel(agentId, sessionId, taskId, requested(options.requestedModel, options.requestedReasoningEffort));
  }
}

import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, events, gt, inArray, lt, lte, sql, type CafeDatabase } from '@pixel-net-cafe/database';
import { DEFAULT_ROOM_ID, type Room, type AgentEvent, type PaginatedEventsResponse } from '@pixel-net-cafe/shared';
import { redact } from '../security/redact.js';

export const commanderId = 'commander-gemini';
export const commanderSession = 'session-commander-gemini';
export type RoomIdentity = Pick<Room, 'id' | 'provider' | 'commanderId' | 'commanderSessionId'>;
export const defaultRoom: RoomIdentity = { id: DEFAULT_ROOM_ID, provider: 'gemini', commanderId, commanderSessionId: commanderSession };
type NewEvent = Pick<AgentEvent, 'type' | 'payload'> & Partial<Omit<AgentEvent, 'sequence' | 'type' | 'payload'>>;
export interface EventPage { beforeSeq?: number; limit?: number; types?: AgentEvent['type'][] }

export class EventEngine {
  readonly listeners = new Set<(event: AgentEvent) => void>();
  private staged: AgentEvent[] | undefined;
  private broadcasting = false;
  private broadcasts: AgentEvent[] = [];
  private effects?: (() => void)[];
  get transactionKey(): object | undefined { return this.staged; }
  afterCommit(fn: () => void) {
    if (this.effects) this.effects.push(fn);
    else {
      try { fn(); }
      catch (error) { console.error('After-commit callback failed', error); }
    }
  }
  constructor(readonly db: CafeDatabase, readonly room: RoomIdentity = defaultRoom) {}

  // SQLite commits the state update and its events before any socket observes them.
  atomic<T>(change: () => T): T {
    if (this.staged) return change();
    const pending: AgentEvent[] = [];
    const effects: (() => void)[] = [];
    this.effects = effects;
    this.staged = pending;
    let result: T;
    try {
      result = this.db.sqlite.transaction(change).immediate();
    } finally {
      this.staged = undefined;
      this.effects = undefined;
    }
    for (const event of pending) this.broadcasts.push(event);
    const nested = this.broadcasting;
    this.broadcasting = true;
    try {
      for (const effect of effects) this.afterCommit(effect);
      if (!nested) {
        for (const event of this.broadcasts) {
          for (const listener of this.listeners) {
            try { listener(event); }
            catch (error) { console.error('Event listener failed', event.id, error); }
          }
        }
        this.broadcasts.length = 0;
      }
    } finally { this.broadcasting = nested; }
    return result;
  }
  private scopedId(key:string) {
    return this.room.id === DEFAULT_ROOM_ID ? key : this.room.id + ':' + key;
  }
  byKey(key:string) {
    return this.db.orm.select({sequence:events.sequence,payload:events.payload}).from(events)
      .where(and(eq(events.roomId,this.room.id),eq(events.id,this.scopedId(key)))).get();
  }
  append(input: NewEvent): AgentEvent {
    return this.atomic(() => {
      const id = input.id ? this.scopedId(input.id) : randomUUID();
      if (input.id) {
        const existing = this.db.orm.select().from(events).where(eq(events.id, id)).get();
        if (existing) return existing;
      }
      const payload = redact(input.payload);
      const event = this.db.orm.insert(events).values({
        agentId: this.room.commanderId, sessionId: this.room.commanderSessionId, source: 'backend', taskId: null,
        timestamp: Date.now(), ...input, roomId: this.room.id, payload: payload === null ? sql`'null'` : payload,
        rawPayload: input.rawPayload === undefined ? payload : redact(input.rawPayload), id,
      }).returning().get();
      this.staged!.push(event);
      return event;
    });
  }
  latest(): number {
    return this.db.orm.select({ n: sql<number>`coalesce(max(sequence),0)` }).from(events).where(eq(events.roomId, this.room.id)).get()!.n;
  }
  latestEvent(): AgentEvent | null {
    return this.db.orm.select().from(events).where(eq(events.roomId, this.room.id)).orderBy(desc(events.sequence)).limit(1).get() ?? null;
  }
  getEventsAfter(lastSequence: number, through?: number, limit?: number): AgentEvent[] {
    const query = this.db.orm.select().from(events).where(and(eq(events.roomId, this.room.id), gt(events.sequence, lastSequence),
      through === undefined ? undefined : lte(events.sequence, through))).orderBy(asc(events.sequence));
    return limit === undefined ? query.all() : query.limit(limit).all();
  }
  getTaskEvents(id: string, query: EventPage = {}) { return this.page('taskId', id, query); }
  getSessionEvents(id: string, query: EventPage = {}) { return this.page('sessionId', id, query); }
  getAgentEvents(id: string, query: EventPage = {}) { return this.page('agentId', id, query); }
  private page(field: 'taskId' | 'sessionId' | 'agentId', id: string, query: EventPage): PaginatedEventsResponse {
    const limit = query.limit ?? 100;
    const items = this.db.orm.select().from(events).where(and(eq(events.roomId, this.room.id), eq(events[field], id),
      query.beforeSeq === undefined ? undefined : lt(events.sequence, query.beforeSeq),
      query.types?.length ? inArray(events.type, query.types) : undefined))
      .orderBy(desc(events.sequence)).limit(limit + 1).all();
    const hasMore = items.length > limit;
    if (hasMore) items.pop();
    return { items, hasMore, nextBeforeSeq: hasMore ? items.at(-1)!.sequence : null };
  }
}

import { asc, eq, seats, type CafeDatabase } from '@pixel-net-cafe/database';
import { DEFAULT_ROOM_ID, type Seat } from '@pixel-net-cafe/shared';
import { EventEngine } from '../events/index.js';

export class SeatManager {
  constructor(private db: CafeDatabase, private events: EventEngine) {}
  list(): Seat[] { return this.db.orm.select().from(seats).where(eq(seats.roomId, this.events.room.id)).orderBy(asc(seats.slotIndex)).all(); }
  available(max: number) {
    const slots = this.list();
    if (slots.filter(s => s.status !== 'free').length >= max) return;
    return slots.find(s => s.slotIndex < max && s.status === 'free');
  }
  resize(max: number) {
    const slots = this.list();
    for (const slot of slots) {
      if (slot.slotIndex >= max && slot.status === 'free') {
        this.db.orm.delete(seats).where(eq(seats.id, slot.id)).run();
        this.emit(slot, 'removed');
      }
    }
    for (let index = 0; index < max; index++) {
      if (slots.some(s => s.slotIndex === index)) continue;
      const added = this.db.orm.insert(seats).values({ id: (this.events.room.id === DEFAULT_ROOM_ID ? '' : this.events.room.id + '-') + 'seat-' + index,
        roomId: this.events.room.id, slotIndex: index,
        status: 'free', updatedAt: Date.now() }).returning().get();
      this.emit(added, 'created');
    }
  }
  transition(slot: Seat, status: Seat['status'], agentId: string | null, taskId: string | null, sessionId: string) {
    const next = this.db.orm.update(seats).set({ status, agentId, taskId, updatedAt: Date.now() })
      .where(eq(seats.id, slot.id)).returning().get();
    this.emit(next, status, sessionId, taskId ?? slot.taskId, agentId ?? slot.agentId);
    return next;
  }
  private emit(seat: Seat, reason: string, sessionId?: string, taskId = seat.taskId, agentId = seat.agentId) {
    this.events.append({ type: 'seat_change', payload: { seat, reason }, taskId,
      ...(sessionId && agentId ? { sessionId, agentId } : {}) });
  }
}

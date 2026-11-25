import { create } from 'zustand';
import { DEFAULT_ROOM_ID } from '@pixel-net-cafe/shared';

export const roomKey = 'pixel-net-cafe-room';
export function savedRoom() {
  try { return sessionStorage.getItem(roomKey) || DEFAULT_ROOM_ID; } catch { return DEFAULT_ROOM_ID; }
}
export const useRoomSelection = create(() => ({ id: savedRoom(), revision: 0 }));

import type { JsonValue } from "./matrix-client.js";
import type { MatrixRoomId, MatrixUserId } from "./matrix-ids.js";

/** A bridged private chat and the contact it is with. */
export interface PrivateChat {
  room: MatrixRoomId;
  contact: MatrixUserId;
}

/**
 * Element lists a room under «People» only when the user's own `m.direct`
 * account data names it. The bridge marks private chats that way for the
 * account owner alone, so staff, who were joined by the server admin, saw every
 * client chat under «Rooms». Returns the user's `m.direct` with these chats
 * added, or undefined when every one is already there; nothing is removed.
 */
export function directChatsWith(current: JsonValue | undefined, chats: readonly PrivateChat[]): Record<string, string[]> | undefined {
  const direct: Record<string, string[]> = {};
  if (current && typeof current === "object" && !Array.isArray(current)) {
    for (const [userId, rooms] of Object.entries(current)) {
      if (Array.isArray(rooms)) direct[userId] = rooms.filter(room => typeof room === "string");
    }
  }
  let changed = false;
  for (const { room, contact } of chats) {
    const rooms = (direct[contact] ??= []);
    if (rooms.includes(room)) continue;
    rooms.push(room);
    changed = true;
  }
  return changed ? direct : undefined;
}

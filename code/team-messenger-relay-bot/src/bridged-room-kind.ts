import type { MatrixUserId } from "./matrix-ids.js";

export interface RoomStateEvent {
  type: string;
  state_key?: string | undefined;
  content: {
    type?: string | undefined;
    users?: Record<string, number> | undefined;
    users_default?: number | undefined;
    events?: Record<string, number> | undefined;
    events_default?: number | undefined;
    invite?: number | undefined;
    name?: string | undefined;
  };
}

/**
 * - `portal`: a bridged chat the account can write in; it gets relay and staff.
 * - `read-only-portal`: a bridged channel the account only reads (Telegram
 *   broadcast channels); nobody can answer there, so it is left alone.
 * - `space`: the per-account space; it gets staff so the account shows in the sidebar.
 * - `telegram-service-chat`: the account's chat with Telegram itself (user 777000),
 *   where login codes arrive; only the owner stays, so no person or index sees them.
 * - `other`: anything else, such as the owner's management room with the bridge
 *   bot or a space the owner cannot invite into.
 */
export type BridgedRoomKind = "portal" | "read-only-portal" | "space" | "telegram-service-chat" | "other";

/** The bridge's ghost of Telegram's service user, which sends login codes. */
export function isTelegramServiceChat(state: RoomStateEvent[]): boolean {
  return state.some(event => event.type === "m.room.member" && event.state_key?.startsWith("@telegram_777000:"));
}

export function bridgedRoomKind(state: RoomStateEvent[], owner: MatrixUserId): BridgedRoomKind {
  const powerLevels = state.find(event => event.type === "m.room.power_levels")?.content;
  const ownerLevel = powerLevels?.users?.[owner] ?? powerLevels?.users_default ?? 0;
  const messageLevel = powerLevels?.events?.["m.room.message"] ?? powerLevels?.events_default ?? 0;
  const canInvite = ownerLevel >= (powerLevels?.invite ?? 0);
  const create = state.find(event => event.type === "m.room.create");
  if (create?.content.type === "m.space") return canInvite ? "space" : "other";
  if (!state.some(event => event.type === "m.bridge")) return "other";
  if (isTelegramServiceChat(state)) return "telegram-service-chat";
  return canInvite && ownerLevel >= messageLevel ? "portal" : "read-only-portal";
}

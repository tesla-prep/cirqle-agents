import type { MatrixUserId } from "./matrix-ids.js";

export interface RoomStateEvent {
  type: string;
  sender?: string | undefined;
  state_key?: string | undefined;
  origin_server_ts?: number | undefined;
  content: {
    type?: string | undefined;
    users?: Record<string, number> | undefined;
    users_default?: number | undefined;
    events?: Record<string, number> | undefined;
    events_default?: number | undefined;
    invite?: number | undefined;
    kick?: number | undefined;
    redact?: number | undefined;
    state_default?: number | undefined;
    name?: string | undefined;
    membership?: string | undefined;
    "com.beeper.room_type"?: string | undefined;
    channel?: { id?: string | undefined; "fi.mau.receiver"?: string | undefined } | undefined;
  };
}

/**
 * - `portal`: a bridged chat the account can write in; it gets relay and staff.
 * - `read-only-portal`: a bridged channel the account only reads (Telegram
 *   broadcast channels); nobody can answer there, so it is left alone.
 * - `followed-channel`: a WhatsApp channel the number follows; its readers
 *   read it there (CIRQLE Messenger's Channels), nobody posts.
 * - `space`: the per-account space; it gets staff so the account shows in the sidebar.
 * - `telegram-service-chat`: the account's chat with Telegram itself (user 777000),
 *   where login codes arrive; only the owner stays, so no person or index sees them.
 * - `other`: anything else, such as the owner's management room with the bridge
 *   bot or a space the owner cannot invite into.
 */
export type BridgedRoomKind = "portal" | "read-only-portal" | "followed-channel" | "space" | "telegram-service-chat" | "other";

/** The bridge's ghost of Telegram's service user, which sends login codes. */
export function isTelegramServiceChat(state: RoomStateEvent[]): boolean {
  return state.some(event => event.type === "m.room.member" && event.state_key?.startsWith("@telegram_777000:"));
}

/** The login a private chat belongs to, as the bridge records it in `m.bridge`; groups have none. */
export function portalReceiver(state: RoomStateEvent[]): string | undefined {
  return state.find(event => event.type === "m.bridge")?.content.channel?.["fi.mau.receiver"] || undefined;
}

/**
 * Whether a bridged chat is the inbox's own: a private chat is the chat of the
 * login it was opened through, so an owner the bridge also joined to another
 * login's private chat only sits in it (2026-10-23: «Main #1» in the chats of
 * «Andrey - Personal»). An inbox with no logins (disconnected) cannot tell and keeps its chats.
 */
export function receivesChat(state: RoomStateEvent[], logins: readonly { id: string }[]): boolean {
  const receiver = portalReceiver(state);
  return !receiver || !logins.length || logins.some(login => login.id === receiver);
}

/**
 * The contact of a bridged private chat: the bridge's puppet of the person
 * (`@whatsapp_…` / `@telegram_…`). Undefined for groups and anything else.
 */
export function privateChatContact(state: RoomStateEvent[]): MatrixUserId | undefined {
  if (state.find(event => event.type === "m.bridge")?.content["com.beeper.room_type"] !== "dm") return undefined;
  const contact = state.find(
    event =>
      event.type === "m.room.member" &&
      /^@(whatsapp|telegram)_/.test(event.state_key ?? "") &&
      (event.content.membership === "join" || event.content.membership === "invite"),
  );
  return contact?.state_key as MatrixUserId | undefined;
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
  if (canInvite && ownerLevel >= messageLevel) return "portal";
  const chatId = state.find(event => event.type === "m.bridge")?.content.channel?.id;
  return canInvite && chatId?.endsWith("@newsletter") ? "followed-channel" : "read-only-portal";
}

/**
 * Staff remove people from a group with Element's «Удалить из чата», which
 * needs the room's kick level, and delete others' messages for everyone,
 * which needs its redact level; the bridge then does both through the
 * account (on WhatsApp an admin's «Delete for everyone»). Returns the staff to
 * raise and the higher of the two levels, or nothing in private chats and in
 * groups where the account cannot give that level.
 */
export function staffToRaiseForRemoval(
  state: RoomStateEvent[],
  owner: MatrixUserId,
  staff: Iterable<MatrixUserId>,
): { level: number; staff: MatrixUserId[] } | undefined {
  const powerLevels = state.find(event => event.type === "m.room.power_levels")?.content;
  const bridge = state.find(event => event.type === "m.bridge")?.content;
  if (!powerLevels || bridge?.["com.beeper.room_type"] === "dm") return undefined;
  const levelOf = (userId: MatrixUserId): number => powerLevels.users?.[userId] ?? powerLevels.users_default ?? 0;
  const level = Math.max(powerLevels.kick ?? 50, powerLevels.redact ?? 50);
  const changeLevel = powerLevels.events?.["m.room.power_levels"] ?? powerLevels.state_default ?? 50;
  if (levelOf(owner) < Math.max(level, changeLevel)) return undefined;
  const raise = [...staff].filter(userId => levelOf(userId) < level);
  return raise.length ? { level, staff: raise } : undefined;
}

import type { MatrixRoomId, MatrixUserId } from "../matrix/matrix-ids.js";

export interface RoomStateEvent {
  type: string;
  state_key?: string | undefined;
  content: {
    membership?: string | undefined;
    displayname?: string | null | undefined;
    "com.beeper.room_type"?: string | undefined;
    channel?: { id?: string | undefined } | undefined;
  };
}

/**
 * How WhatsApp names the contact of a private chat: by number, or only by a
 * hidden id (LID) whose number the bridge may learn later.
 */
type WhatsAppContactAddress = { kind: "phone"; phone: string } | { kind: "lid"; lid: string };

/** A bridged WhatsApp private chat between one of our numbers and one contact. */
export interface WhatsAppChat {
  room: MatrixRoomId;
  /** `@account_whatsapp_<name>`: which of our numbers the chat is on (one Directory inbox). */
  numberOwner: MatrixUserId;
  /** The bridge's puppet of the contact; every other `@whatsapp_` puppet in the chat is our own number. */
  contactPuppet: MatrixUserId;
  contactAddress: WhatsAppContactAddress;
  contactName: string | undefined;
}

/**
 * Reads a private chat from its room state: the bridge's `m.bridge` names the
 * chat by the contact's WhatsApp id (`<number>@s.whatsapp.net` or `<lid>@lid`),
 * and the contact's puppet is `@whatsapp_<number>` or `@whatsapp_lid-<lid>`.
 * Undefined for groups and anything not bridged. The relay bot joins the
 * adapter only to private chats of the inboxes switched on in Directory.
 */
export function whatsAppChatFrom(room: MatrixRoomId, state: readonly RoomStateEvent[], serverName: string): WhatsAppChat | undefined {
  const bridge = state.find(event => event.type === "m.bridge")?.content;
  if (bridge?.["com.beeper.room_type"] !== "dm") return undefined;
  const portal = bridge.channel?.id?.match(/^(\d+)@(s\.whatsapp\.net|lid)$/);
  if (!portal?.[1]) return undefined;
  const byNumber = portal[2] === "s.whatsapp.net";
  const contactPuppet = `@whatsapp_${byNumber ? "" : "lid-"}${portal[1]}:${serverName}` as MatrixUserId;
  const joined = (userId: string | undefined) =>
    state.find(event => event.type === "m.room.member" && event.state_key === userId)?.content;
  const ownerPattern = new RegExp(`^@account_whatsapp_[a-z0-9._-]{1,64}:${serverName.replace(/[.]/g, "\\.")}$`);
  const numberOwner = state.find(
    event => event.type === "m.room.member" && ownerPattern.test(event.state_key ?? "") && event.content.membership === "join",
  )?.state_key as MatrixUserId | undefined;
  if (!numberOwner) return undefined;
  return {
    room,
    numberOwner,
    contactPuppet,
    contactAddress: byNumber ? { kind: "phone", phone: `+${portal[1]}` } : { kind: "lid", lid: portal[1] },
    contactName: joined(contactPuppet)?.displayname?.replace(/ \(WA\)$/, "").trim() || undefined,
  };
}

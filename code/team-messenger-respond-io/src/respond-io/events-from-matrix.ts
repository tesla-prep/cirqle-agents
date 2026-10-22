import type { ReadReceipt, RoomEvent } from "../matrix/appservice-transaction.js";
import type { MatrixContentUri, MatrixUserId } from "../matrix/matrix-ids.js";
import type { SharedChatFile } from "../media-links.js";
import type { WhatsAppChat } from "../whatsapp-chats/whatsapp-chat.js";
import type { RespondIoChatMessage, RespondIoEvent } from "./respond-io-messages.js";

/**
 * Who wrote a message in a private chat, as Respond.io sees it:
 *
 *   contact's puppet                         ──> customer   (`message`)
 *   our number's own puppet (sent from the
 *   phone), staff in Element, the owner      ──> our side   (`message_echo`)
 *   the adapter itself (already in Respond.io),
 *   bridge bot, relay bot, Learning Center   ──> ignored
 */
export type ChatAuthor = "customer" | "our-side" | "ignored";

export function chatAuthorOf(sender: string, chat: WhatsAppChat, adapter: MatrixUserId, serverName: string): ChatAuthor {
  if (sender === chat.contactPuppet) return "customer";
  if (sender === adapter || !sender.endsWith(`:${serverName}`)) return "ignored";
  if (/^@(whatsappbot|relay-bot|learning-center):/.test(sender)) return "ignored";
  return "our-side";
}

const textLimit = 7000;
const attachmentKinds: Record<string, "image" | "video" | "audio" | "file"> = {
  "m.image": "image",
  "m.video": "video",
  "m.audio": "audio",
  "m.file": "file",
};

/**
 * A chat message in Respond.io's shapes. A file with a caption becomes the
 * file plus the caption as text (an image keeps it as its description too, up
 * to 256 characters). Edits, notices and anything else are left out.
 */
export function respondIoMessagesOf(event: RoomEvent, linkFor: (file: SharedChatFile) => string): RespondIoChatMessage[] {
  const content = event.content;
  if (content["m.relates_to"]?.rel_type === "m.replace") return [];
  const msgtype = event.type === "m.sticker" ? "m.image" : content.msgtype;
  if (event.type !== "m.room.message" && event.type !== "m.sticker") return [];
  const body = content.body ?? "";
  if (msgtype === "m.text" || msgtype === "m.emote") return body ? [{ type: "text", text: body.slice(0, textLimit) }] : [];
  if (msgtype === "m.location") {
    const geo = content.geo_uri?.match(/^geo:(-?[\d.]+),(-?[\d.]+)/);
    if (!geo?.[1] || !geo[2]) return [];
    return [{ type: "location", latitude: Number(geo[1]), longitude: Number(geo[2]), ...(body ? { address: body.slice(0, 256) } : {}) }];
  }
  const kind = msgtype ? attachmentKinds[msgtype] : undefined;
  if (!kind || !content.url?.startsWith("mxc://")) return [];
  const fileName = (content.filename || body || "file").slice(0, 256);
  const caption = content.filename && body && body !== content.filename ? body : undefined;
  const mimeType = content.info?.mimetype;
  const attachment: RespondIoChatMessage = {
    type: "attachment",
    attachment: {
      type: kind,
      url: linkFor({ uri: content.url as MatrixContentUri, fileName, mimeType }),
      fileName,
      ...(mimeType ? { mimeType } : {}),
      ...(caption && kind === "image" ? { description: caption.slice(0, 256) } : {}),
    },
  };
  return caption ? [attachment, { type: "text", text: caption.slice(0, textLimit) }] : [attachment];
}

/** Respond.io's `mId` for the n-th piece of one Matrix event (a file's caption is the second piece). */
export function messageIdOf(eventId: string, piece: number): string {
  return piece === 0 ? eventId : `${eventId}:${piece}`;
}

/**
 * The bridge's `com.beeper.message_send_status` for a message our side sent:
 * taken by WhatsApp (`sent`), on the contact's phone (`delivered`), or refused.
 */
export function deliveryStatusOf(event: RoomEvent): Extract<RespondIoEvent, { type: "message_status" }> | undefined {
  const target = event.content["m.relates_to"]?.event_id;
  if (event.type !== "com.beeper.message_send_status" || !target) return undefined;
  const base = { type: "message_status" as const, mId: target, timestamp: event.origin_server_ts };
  if (event.content.status === "SUCCESS") {
    return { ...base, status: { value: event.content.delivered_to_users?.length ? "delivered" : "sent" } };
  }
  if (event.content.status === "FAIL") {
    return { ...base, status: { value: "failed", message: event.content.message || event.content.reason || "WhatsApp did not take the message" } };
  }
  return undefined;
}

/** The contact's read receipts in a chat: WhatsApp's blue ticks, which the bridge sends as the contact's puppet. */
export function readStatusesOf(receipt: ReadReceipt, chat: WhatsAppChat): RespondIoEvent[] {
  return Object.entries(receipt.content).flatMap(([eventId, receipts]) => {
    const read = receipts["m.read"]?.[chat.contactPuppet];
    return read ? [{ type: "message_status" as const, mId: eventId, timestamp: read.ts ?? Date.now(), status: { value: "read" as const } }] : [];
  });
}

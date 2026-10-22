import { timingSafeEqual } from "node:crypto";

import { z } from "zod";

import { contactAllowed, type RespondIoAdapterConfiguration } from "./config.js";
import type { AdapterMatrixClient } from "./matrix/adapter-matrix-client.js";
import type { MatrixEventId, MatrixRoomId } from "./matrix/matrix-ids.js";
import { fileNameFromUrl, matrixAttachmentContentOf, matrixContentOf } from "./respond-io/matrix-content-of.js";
import { managerMessageRequestSchema, type RespondIoAttachment, type RespondIoContactId } from "./respond-io/respond-io-messages.js";
import type { WhatsAppChat } from "./whatsapp-chats/whatsapp-chat.js";
import type { WhatsAppChatDirectory } from "./whatsapp-chats/whatsapp-chat-directory.js";

/** What `POST <base>/message` answers Respond.io. */
export type ManagerMessageOutcome =
  | { status: 200; body: { mId: MatrixEventId } }
  | { status: 400 | 401 | 404 | 502; body: { error: string } };

const maxAttachmentBytes = 100 * 1024 * 1024;

/**
 * A manager's message from Respond.io goes into the contact's private chat as
 * the adapter's user; relay mode sends it out from our number. Its Matrix event
 * id is the `mId`, which the bridge's receipts later refer to. A contact with no
 * chat yet gets one opened by the relay bot (`openChat`).
 */
export async function sendManagerMessage(
  configuration: RespondIoAdapterConfiguration,
  chats: WhatsAppChatDirectory,
  client: AdapterMatrixClient,
  authorization: string | undefined,
  requestBody: string,
): Promise<ManagerMessageOutcome> {
  const parsed = managerMessageRequestSchema.safeParse(parseJson(requestBody));
  if (!parsed.success) return { status: 400, body: { error: "unsupported message" } };
  const request = parsed.data;
  const channel = configuration.channel;
  if (request.channelId !== channel.channelId || !tokenMatches(authorization, channel.apiToken)) {
    return { status: 401, body: { error: "unauthorized" } };
  }
  if (!contactAllowed(configuration, request.contactId)) return { status: 404, body: { error: "this contact is outside the pilot list" } };
  const contact = request.contactId as RespondIoContactId;
  const opened = (await chats.chatWith(contact)) ?? (await openChat(configuration, chats, contact));
  if ("error" in opened) return { status: 404, body: opened };
  const chat = opened;
  const message = request.message;
  const content =
    message.type === "attachment"
      ? matrixAttachmentContentOf({ attachment: message.attachment, ...(await copyAttachment(client, message.attachment)) })
      : matrixContentOf(message);
  const eventId = await client.send(chat.room, "m.room.message", content);
  console.log(`${chat.room}: ${message.type} from Respond.io sent as ${eventId}`);
  return { status: 200, body: { mId: eventId } };
}

/**
 * A manager writes first: the relay bot opens the private chat through the
 * bridge from a switched-on number (its rule: respond-io-chats.ts) and joins the
 * adapter's user, which the adapter waits for, up to 30 seconds.
 */
async function openChat(
  configuration: RespondIoAdapterConfiguration,
  chats: WhatsAppChatDirectory,
  contact: RespondIoContactId,
): Promise<WhatsAppChat | { error: string }> {
  if (!configuration.relayBot) return { error: "this contact has no WhatsApp chat with our number yet" };
  const response = await fetch(`${configuration.relayBot.url}/api/respond-io/chats`, {
    method: "POST",
    headers: { Authorization: `Bearer ${configuration.relayBot.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ phone: `+${contact.replace(/\D/g, "")}` }),
    signal: AbortSignal.timeout(90_000),
  });
  const answer = openedChatSchema.parse(await response.json());
  if (!response.ok || !answer.room) return { error: answer.error ?? `the relay bot answered ${response.status}` };
  const room = answer.room as MatrixRoomId;
  for (let waited = 0; waited < 30; waited++) {
    chats.forget(room);
    const chat = await chats.chatIn(room).catch(() => undefined);
    if (chat) {
      console.log(`${room}: chat opened for a first message to ${contact}`);
      return chat;
    }
    await new Promise(resolve => setTimeout(resolve, 1_000));
  }
  return { error: "the new chat was not ready in 30 seconds" };
}

const openedChatSchema = z.object({ room: z.string().optional(), error: z.string().optional() });

/** Respond.io links the file publicly; the bridge needs it in the homeserver's media repository. */
async function copyAttachment(client: AdapterMatrixClient, attachment: RespondIoAttachment) {
  const response = await fetch(attachment.url, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`downloading the attachment failed: ${response.status}`);
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > maxAttachmentBytes) throw new Error(`attachment too large: ${declared} bytes`);
  const file = new Uint8Array(await response.arrayBuffer());
  if (file.byteLength > maxAttachmentBytes) throw new Error(`attachment too large: ${file.byteLength} bytes`);
  const mimeType = attachment.mimeType || response.headers.get("content-type")?.split(";")[0] || "application/octet-stream";
  const uri = await client.upload(file, mimeType, attachment.fileName || fileNameFromUrl(attachment.url));
  return { uri, size: file.byteLength, mimeType };
}

function tokenMatches(authorization: string | undefined, apiToken: string): boolean {
  const received = Buffer.from(authorization?.replace(/^Bearer /i, "") ?? "");
  const expected = Buffer.from(apiToken);
  return received.length === expected.length && timingSafeEqual(received, expected);
}

function parseJson(text: string): object | null {
  try {
    return JSON.parse(text) as object;
  } catch {
    return null;
  }
}

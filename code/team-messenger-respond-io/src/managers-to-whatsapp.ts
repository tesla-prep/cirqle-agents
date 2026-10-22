import { timingSafeEqual } from "node:crypto";

import { contactAllowed, type RespondIoAdapterConfiguration } from "./config.js";
import type { AdapterMatrixClient } from "./matrix/adapter-matrix-client.js";
import type { MatrixEventId } from "./matrix/matrix-ids.js";
import { fileNameFromUrl, matrixAttachmentContentOf, matrixContentOf } from "./respond-io/matrix-content-of.js";
import { managerMessageRequestSchema, type RespondIoAttachment, type RespondIoContactId } from "./respond-io/respond-io-messages.js";
import type { WhatsAppChatDirectory } from "./whatsapp-chats/whatsapp-chat-directory.js";

/** What `POST <base>/message` answers Respond.io. */
export type ManagerMessageOutcome =
  | { status: 200; body: { mId: MatrixEventId } }
  | { status: 400 | 401 | 404 | 502; body: { error: string } };

const maxAttachmentBytes = 100 * 1024 * 1024;

/**
 * A manager's message from Respond.io goes into the contact's private chat as
 * the adapter's user; relay mode sends it out from our number. Its Matrix event
 * id is the `mId`, which the bridge's receipts later refer to. The chat must
 * already exist in an inbox switched on for Respond.io: otherwise 404.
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
  const chat = contactAllowed(configuration, request.contactId) ? await chats.chatWith(request.contactId as RespondIoContactId) : undefined;
  if (!chat) return { status: 404, body: { error: "this contact has no WhatsApp chat with our number yet" } };
  const message = request.message;
  const content =
    message.type === "attachment"
      ? matrixAttachmentContentOf({ attachment: message.attachment, ...(await copyAttachment(client, message.attachment)) })
      : matrixContentOf(message);
  const eventId = await client.send(chat.room, "m.room.message", content);
  console.log(`${chat.room}: ${message.type} from Respond.io sent as ${eventId}`);
  return { status: 200, body: { mId: eventId } };
}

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

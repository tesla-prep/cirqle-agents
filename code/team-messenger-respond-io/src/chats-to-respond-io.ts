import { contactAllowed, type RespondIoAdapterConfiguration } from "./config.js";
import { readReceiptsOf, type appserviceTransactionSchema } from "./matrix/appservice-transaction.js";
import type { MatrixRoomId } from "./matrix/matrix-ids.js";
import { signFileLink } from "./media-links.js";
import {
  chatAuthorOf,
  deliveryStatusOf,
  messageIdOf,
  readStatusesOf,
  respondIoMessagesOf,
} from "./respond-io/events-from-matrix.js";
import type { RespondIoEvent } from "./respond-io/respond-io-messages.js";
import { postToRespondIo } from "./respond-io/respond-io-webhook.js";
import type { WhatsAppChatDirectory } from "./whatsapp-chats/whatsapp-chat-directory.js";
import type { z } from "zod";

type AppserviceTransaction = z.infer<typeof appserviceTransactionSchema>;

/**
 * Turns what happens in the connected private chats into Respond.io webhook
 * events: the customer's messages, our side's replies from Element or the
 * phone as echoes, and the bridge's delivery and read receipts. Messages the
 * adapter itself sent came from Respond.io, so they are never echoed back.
 * Transactions are handled one at a time, so Respond.io sees a chat in order.
 */
export class ChatsToRespondIo {
  private queue = Promise.resolve();
  /** The bridge reports "delivered" once per device of the contact; Respond.io gets each status of a message once. */
  private readonly sentStatuses = new Set<string>();

  constructor(
    private readonly configuration: RespondIoAdapterConfiguration,
    private readonly chats: WhatsAppChatDirectory,
  ) {}

  handle(transaction: AppserviceTransaction): Promise<void> {
    const work = () => this.forward(transaction);
    this.queue = this.queue.then(work, work);
    return this.queue;
  }

  private async forward(transaction: AppserviceTransaction): Promise<void> {
    for (const event of transaction.events) {
      if (event.type === "m.room.member" || event.type === "m.bridge") this.chats.forget(event.room_id as MatrixRoomId);
      const status = deliveryStatusOf(event);
      if (status) {
        const key = `${status.mId}:${status.status.value}`;
        if (!this.sentStatuses.has(key)) await this.send(event.room_id as MatrixRoomId, [status]);
        if (this.sentStatuses.add(key).size > 5000) this.sentStatuses.clear();
        continue;
      }
      await this.forwardMessage(event).catch(error => console.error(`${event.event_id}: forwarding failed`, errorText(error)));
    }
    for (const receipt of readReceiptsOf(transaction)) {
      const chat = await this.chats.chatIn(receipt.room_id as MatrixRoomId).catch(() => undefined);
      if (chat) await this.send(chat.room, readStatusesOf(receipt, chat));
    }
  }

  private async forwardMessage(event: AppserviceTransaction["events"][number]): Promise<void> {
    if (event.type !== "m.room.message" && event.type !== "m.sticker") return;
    const chat = await this.chats.chatIn(event.room_id as MatrixRoomId);
    if (!chat) return;
    this.chats.noteActivity(chat.room, event.origin_server_ts);
    const author = chatAuthorOf(event.sender, chat, this.configuration.adapterUserId, this.configuration.serverName);
    if (author === "ignored") return;
    const expiresAt = new Date(Date.now() + this.configuration.fileLinkTtlMs);
    const messages = respondIoMessagesOf(event, file => {
      const link = new URL(`${this.configuration.publicUrl.pathname}/files/${signFileLink(file, this.configuration.fileLinkSecret, expiresAt)}`, this.configuration.publicUrl);
      return link.toString();
    });
    const type = author === "customer" ? "message" : "message_echo";
    await this.send(
      chat.room,
      messages.map((message, piece) => ({ type, mId: messageIdOf(event.event_id, piece), timestamp: event.origin_server_ts, message })),
    );
  }

  private async send(room: MatrixRoomId, events: RespondIoEvent[]): Promise<void> {
    if (!events.length) return;
    const chat = await this.chats.chatIn(room);
    if (!chat) return;
    const contactId = this.chats.contactIdOf(chat);
    if (!contactId) {
      console.log(`${room}: skipped ${events.length} event(s), WhatsApp has not told the bridge this contact's number yet`);
      return;
    }
    if (!contactAllowed(this.configuration, contactId)) return;
    const withMessage = events.some(event => event.type !== "message_status");
    const contact = withMessage ? { phone: contactId, ...(chat.contactName ? { firstName: chat.contactName.slice(0, 50) } : {}) } : undefined;
    await postToRespondIo(this.configuration.webhookUrl, this.configuration.channel, contactId, events, contact).then(
      () => console.log(`${room}: ${events.map(event => (event.type === "message_status" ? event.status.value : event.type)).join(", ")} to Respond.io`),
      error => console.error(`${room}: ${errorText(error)}`),
    );
  }
}

function errorText(error: Error | string | object | undefined): string {
  return error instanceof Error ? error.message : String(error);
}

import type { AdapterMatrixClient } from "../matrix/adapter-matrix-client.js";
import type { MatrixRoomId } from "../matrix/matrix-ids.js";
import type { RespondIoContactId } from "../respond-io/respond-io-messages.js";
import type { LidPhoneBook } from "./lid-phone-book.js";
import { whatsAppChatFrom, type WhatsAppChat } from "./whatsapp-chat.js";

/**
 * The private chats the relay bot joined the adapter's user to, read from room
 * state and kept until the room's membership or bridge info changes. Finding
 * the chat for a number re-reads every room at most every 30 seconds, so a chat
 * opened a moment ago is found without hammering the homeserver. A contact who
 * talks to two of our numbers is answered in the chat that was active last.
 */
export class WhatsAppChatDirectory {
  private readonly chats = new Map<MatrixRoomId, WhatsAppChat | null>();
  private readonly lastActivity = new Map<MatrixRoomId, number>();
  private lastFullRead = 0;

  constructor(
    private readonly client: AdapterMatrixClient,
    private readonly serverName: string,
    private readonly lidPhones: LidPhoneBook,
  ) {}

  async chatIn(room: MatrixRoomId): Promise<WhatsAppChat | undefined> {
    if (!this.chats.has(room)) {
      this.chats.set(room, whatsAppChatFrom(room, await this.client.roomState(room), this.serverName) ?? null);
    }
    return this.chats.get(room) ?? undefined;
  }

  noteActivity(room: MatrixRoomId, at: number): void {
    this.lastActivity.set(room, Math.max(at, this.lastActivity.get(room) ?? 0));
  }

  forget(room: MatrixRoomId): void {
    this.chats.delete(room);
  }

  /** The contact's number, or undefined while WhatsApp shows them only by a LID the bridge has no number for. */
  contactIdOf(chat: WhatsAppChat): RespondIoContactId | undefined {
    const address = chat.contactAddress;
    return (address.kind === "phone" ? address.phone : this.lidPhones.phoneOf(address.lid)) as RespondIoContactId | undefined;
  }

  async chatWith(contact: RespondIoContactId): Promise<WhatsAppChat | undefined> {
    const digits = (phone: string | undefined) => phone?.replace(/\D/g, "");
    const latest = () =>
      [...this.chats.values()]
        .filter((chat): chat is WhatsAppChat => !!chat && digits(this.contactIdOf(chat)) === digits(contact))
        .sort((a, b) => (this.lastActivity.get(b.room) ?? 0) - (this.lastActivity.get(a.room) ?? 0))[0];
    if (latest() || Date.now() - this.lastFullRead < 30_000) return latest();
    this.lastFullRead = Date.now();
    for (const room of await this.client.joinedRooms()) {
      await this.chatIn(room).catch(error => console.error(`${room}: reading the chat failed`, error instanceof Error ? error.message : error));
    }
    return latest();
  }
}

import { isTelegramServiceChat } from "../bridged-room-kind.js";
import type { MatrixAppserviceClient } from "../matrix-client.js";
import type { MatrixRoomId, MatrixUserId } from "../matrix-ids.js";

/** "Login code: 12345", "Код для входа в Telegram: 71583": the first run of five or six digits. */
export function loginCodeIn(text: string): string | undefined {
  return text.match(/(?<!\d)(\d{5,6})(?!\d)/)?.[1];
}

/**
 * Telegram sends an account's login codes to its other sessions as messages
 * from its service user 777000. The bridge session is one of them, so every
 * code lands in the account's "Telegram" chat, which only the owner reads.
 */
export class TelegramLoginCodes {
  private readonly serviceChats = new Map<MatrixUserId, MatrixRoomId>();

  constructor(private readonly client: MatrixAppserviceClient) {}

  /** The newest code that arrived after `since`, if any. */
  async latest(owner: MatrixUserId, since: Date): Promise<string | undefined> {
    const room = await this.serviceChat(owner);
    if (!room) return undefined;
    for (const message of await this.client.recentMessages(room, owner, 10)) {
      if (!message.sender.startsWith("@telegram_777000:") || message.sentAt < since) continue;
      const code = loginCodeIn(message.body);
      if (code) return code;
    }
    return undefined;
  }

  /** The bridge opens the chat with the first message from Telegram, so it may not exist yet. */
  private async serviceChat(owner: MatrixUserId): Promise<MatrixRoomId | undefined> {
    const known = this.serviceChats.get(owner);
    if (known) return known;
    for (const room of await this.client.joinedRooms(owner)) {
      if (isTelegramServiceChat(await this.client.roomState(room, owner))) {
        this.serviceChats.set(owner, room);
        return room;
      }
    }
    return undefined;
  }
}

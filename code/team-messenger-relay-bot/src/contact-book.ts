import { z } from "zod";

import type { RoomStateEvent } from "./bridged-room-kind.js";
import { ElementChatRefusal } from "./element-chats/element-chats.js";
import type { MatrixAppserviceClient } from "./matrix-client.js";
import { relayBotId, type MatrixRoomId, type MatrixUserId } from "./matrix-ids.js";

/**
 * The company's shared contact book (VLA-864): one list of names and numbers,
 * the same on every WhatsApp number and Telegram account, that staff keep in
 * CIRQLE Messenger and employees' agents keep through QBrain.
 *
 *   room only the relay bot is in (its id in the bot's account data `com.cirqle.team_messenger.contact_book`)
 *     state com.cirqle.team_messenger.contact, key "+14695551234"
 *       { "name": "Anna Petrova", "changed_by": "@vchizhov:matrix.cirqlecirqle.com" }
 *
 * The number is the key, so one number is one contact; when it changed is the
 * event's `origin_server_ts`. A deleted contact keeps its key with no name.
 * Who may change it: the Directory uids Learning Center sends from the
 * `messenger_contacts.write` grant (account data `com.cirqle.team_messenger.contact_editors`).
 */
export const contactEventType = "com.cirqle.team_messenger.contact";
const bookRoomType = "com.cirqle.team_messenger.contact_book";
const editorsType = "com.cirqle.team_messenger.contact_editors";

export interface BookContact {
  number: string;
  name: string;
  changed_by: string;
  changed_at: number;
}

const contactSchema = z.object({ name: z.string().optional(), changed_by: z.string() });
const bookRoomSchema = z.object({ room_id: z.string().startsWith("!") });
const editorsSchema = z.object({ editors: z.array(z.string()) });

/** "+1 (469) 555-12.34" → "+14695551234"; undefined without a country code or with too few or many digits. */
export function bookNumber(text: string): string | undefined {
  const number = text.replace(/[\s().-]/g, "");
  return /^\+\d{8,15}$/.test(number) ? number : undefined;
}

/** The contacts a book room's state lists, deleted ones left out. */
function bookContacts(state: RoomStateEvent[]): BookContact[] {
  return state.flatMap(event => {
    const content = event.type === contactEventType ? contactSchema.safeParse(event.content).data : undefined;
    if (!content?.name || !event.state_key) return [];
    return [{ number: event.state_key, name: content.name, changed_by: content.changed_by, changed_at: event.origin_server_ts ?? 0 }];
  });
}

export class ContactBook {
  private room: Promise<MatrixRoomId> | undefined;
  private queue = Promise.resolve();

  constructor(
    private readonly client: MatrixAppserviceClient,
    private readonly serverName: string,
  ) {}

  async list(): Promise<BookContact[]> {
    return bookContacts(await this.client.roomState(await this.bookRoom(), this.bot));
  }

  /** Whether a staff member may change the book in the messenger. */
  async canEdit(userId: MatrixUserId): Promise<boolean> {
    return (await this.editors()).some(uid => `@${uid}:${this.serverName}` === userId);
  }

  async editors(): Promise<string[]> {
    const stored = await this.client.ownAccountData(editorsType);
    return stored === undefined ? [] : editorsSchema.parse(stored).editors;
  }

  async setEditors(editors: readonly string[]): Promise<void> {
    await this.client.setOwnAccountData(editorsType, { editors: [...new Set(editors)] });
  }

  /** Adds a contact, or changes the one that has `previousNumber` (its name, its number or both). */
  save(by: MatrixUserId, input: { number: string; name: string; previousNumber?: string | undefined }): Promise<BookContact> {
    return this.serialized(async () => {
      const number = bookNumber(input.number);
      if (!number) throw new ElementChatRefusal("Type the number with its country code, like +1 214 555 0100");
      const name = input.name.trim();
      if (!name) throw new ElementChatRefusal("Type a name");
      const book = new Map((await this.list()).map(contact => [contact.number, contact]));
      const previous = input.previousNumber === undefined ? undefined : bookNumber(input.previousNumber);
      if (input.previousNumber !== undefined && (!previous || !book.has(previous))) {
        throw new ElementChatRefusal("This contact is no longer in contacts", 404);
      }
      const taken = number === previous ? undefined : book.get(number);
      if (taken) throw new ElementChatRefusal(`${number} is already in contacts as «${taken.name}»`, 409);
      const room = await this.bookRoom();
      await this.client.sendState(room, contactEventType, number, { name, changed_by: by }, this.bot);
      if (previous && previous !== number) await this.client.sendState(room, contactEventType, previous, { changed_by: by }, this.bot);
      console.log(`${by} ${previous ? "changed" : "added"} a contact in the shared book`);
      return { number, name, changed_by: by, changed_at: Date.now() };
    });
  }

  remove(by: MatrixUserId, numberText: string): Promise<void> {
    return this.serialized(async () => {
      const number = bookNumber(numberText);
      if (!number || !(await this.list()).some(contact => contact.number === number)) {
        throw new ElementChatRefusal("This contact is no longer in contacts", 404);
      }
      await this.client.sendState(await this.bookRoom(), contactEventType, number, { changed_by: by }, this.bot);
      console.log(`${by} deleted a contact from the shared book`);
    });
  }

  /** Adds the contacts whose numbers the book does not have yet; returns how many it added. */
  addMissing(by: MatrixUserId, contacts: ReadonlyMap<string, string>): Promise<number> {
    return this.serialized(async () => {
      const known = new Set((await this.list()).map(contact => contact.number));
      const room = await this.bookRoom();
      let added = 0;
      for (const [number, name] of contacts) {
        if (known.has(number)) continue;
        await this.client.sendState(room, contactEventType, number, { name, changed_by: by }, this.bot);
        added++;
      }
      return added;
    });
  }

  private get bot(): MatrixUserId {
    return relayBotId(this.serverName);
  }

  /** The book's room, created the first time it is needed. */
  private bookRoom(): Promise<MatrixRoomId> {
    this.room ??= (async () => {
      const stored = bookRoomSchema.safeParse(await this.client.ownAccountData(bookRoomType)).data;
      if (stored) return stored.room_id as MatrixRoomId;
      const room = await this.client.createPrivateRoom("CIRQLE contacts");
      await this.client.setOwnAccountData(bookRoomType, { room_id: room });
      console.log(`created the shared contact book ${room}`);
      return room;
    })();
    this.room.catch(() => {
      this.room = undefined;
    });
    return this.room;
  }

  /** Two changes at once could both find a number free; one change at a time. */
  private serialized<Value>(work: () => Promise<Value>): Promise<Value> {
    const result = this.queue.then(work, work);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }
}

import type { BookContact } from "../contact-book.js";
import type { BridgeName, MatrixUserId } from "../matrix-ids.js";
import { newChatUserId } from "./new-chat-users.js";

/** A contact of the shared book as one inbox would reach them, as CIRQLE Messenger lists it under «New chat». */
export interface PhoneBookEntry {
  user_id: MatrixUserId;
  name: string;
  number: string;
}

/**
 * The shared contact book (VLA-864) as contacts of one inbox, the @newchat_… users the search offers,
 * so the same book is on every number and picking one starts the chat through that inbox.
 * The number's own phone book is not listed.
 */
export function inboxBook(book: readonly BookContact[], bridge: BridgeName, accountName: string, serverName: string): PhoneBookEntry[] {
  return book.flatMap(contact => {
    const user_id = newChatUserId({ bridge, accountName, identifier: contact.number }, serverName);
    return user_id ? [{ user_id, name: contact.name, number: contact.number }] : [];
  });
}

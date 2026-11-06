import type { RoomStateEvent } from "./bridged-room-kind.js";
import { bookNumber, type ContactBook } from "./contact-book.js";
import type { ConnectedAccountRegistry } from "./connected-account-registry.js";
import type { MatrixAppserviceClient } from "./matrix-client.js";
import { relayBotId } from "./matrix-ids.js";

/**
 * The person of a bridged private chat as a contact for the shared book: the
 * chat's name and the number, from the WhatsApp chat id (`<digits>@s.whatsapp.net`)
 * or, for a chat WhatsApp names by LID, from the bridge's LID → number pairs.
 * Telegram does not give the bot people's numbers, so its chats have none.
 */
export function chatContact(state: RoomStateEvent[], lidPhones: ReadonlyMap<string, string>): { number: string; name: string } | undefined {
  const bridge = state.find(event => event.type === "m.bridge")?.content;
  if (bridge?.["com.beeper.room_type"] !== "dm") return undefined;
  const chatId = bridge.channel?.id ?? "";
  const digits = chatId.match(/^(\d+)@s\.whatsapp\.net$/)?.[1];
  const lid = chatId.match(/^(\d+)@lid$/)?.[1];
  const number = bookNumber(digits ? `+${digits}` : (lid && lidPhones.get(lid)) || "");
  if (!number) return undefined;
  const name = (state.find(event => event.type === "m.room.name")?.content.name ?? "").replace(/\s*\(WA\)$/, "").trim();
  return { number, name: name || number };
}

/**
 * The book's first fill (VLA-864, decided 2026-11-06): the people of every
 * number's private chats, named as the chat is. Numbers the book already has
 * are left as they are; a number in chats of several of our numbers takes the
 * name of the first. Without `apply` it only counts.
 */
export async function fillBookFromChats(
  deps: { client: MatrixAppserviceClient; registry: ConnectedAccountRegistry; book: ContactBook; serverName: string; lidPhones: () => ReadonlyMap<string, string> },
  apply: boolean,
): Promise<{ chats: number; numbers: number; alreadyInBook: number; added: number }> {
  const lidPhones = deps.lidPhones();
  const found = new Map<string, string>();
  let chats = 0;
  for (const account of await deps.registry.list()) {
    for (const room of await deps.client.joinedRooms(account.ownerId).catch(() => [])) {
      const state = await deps.client.roomState(room, account.ownerId).catch(() => []);
      const contact = chatContact(state, lidPhones);
      if (!contact) continue;
      chats++;
      if (!found.has(contact.number)) found.set(contact.number, contact.name);
    }
  }
  const known = new Set((await deps.book.list()).map(contact => contact.number));
  const alreadyInBook = [...found.keys()].filter(number => known.has(number)).length;
  const added = apply ? await deps.book.addMissing(relayBotId(deps.serverName), found) : 0;
  const counts = { chats, numbers: found.size, alreadyInBook, added };
  console.log(`shared contact book fill${apply ? "" : " (dry run)"}: ${JSON.stringify(counts)}`);
  return counts;
}

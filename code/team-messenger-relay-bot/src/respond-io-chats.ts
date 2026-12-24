import { WhatsAppChatRefusal } from "./whatsapp-first-chats.js";
import { primaryLogin } from "./account-logins.js";
import { BridgeLoginError, type BridgeLogin, type BridgeProvisioningClient } from "./account-connection/bridge-provisioning-client.js";
import type { ConnectedAccountRegistry } from "./connected-account-registry.js";
import { inboxIdOf, type InboxId } from "./inbox-readers.js";
import type { ConnectedAccount, MatrixRoomId } from "./matrix-ids.js";
import type { RespondIoInboxRegistry } from "./respond-io-inboxes.js";

/** A WhatsApp number a manager's first message can go out from: switched on for Respond.io, with a connected login. */
export interface NewChatNumber {
  account: ConnectedAccount;
  inbox: InboxId;
  loginId: string;
}

/**
 * Which number writes first to someone who never wrote to us: the first
 * switched-on number in Directory's list (the order numbers were added) whose
 * WhatsApp login is connected. A contact who already has a chat is answered in
 * that chat by the adapter and never gets here.
 */
export function numberForNewChat(
  accounts: readonly ConnectedAccount[],
  switchedOn: ReadonlySet<InboxId>,
  loginsOf: ReadonlyMap<ConnectedAccount, readonly BridgeLogin[]>,
): NewChatNumber | undefined {
  for (const account of accounts) {
    const inbox = inboxIdOf(account.bridge.name, account.accountName);
    if (account.bridge.name !== "whatsapp" || !switchedOn.has(inbox)) continue;
    const login = primaryLogin(loginsOf.get(account) ?? []);
    // A restricted number is still chosen: the new-chat guard refuses it rather than moving the contact to the next number.
    if (login && !login.loggedOut && (!login.state || login.state === "CONNECTED")) return { account, inbox, loginId: login.id };
  }
  return undefined;
}

export type NewRespondIoChat = { room: MatrixRoomId; inbox: InboxId } | { refused: string };

/**
 * `POST /api/respond-io/chats {phone}` from the Respond.io adapter: opens the
 * private chat with `phone` through the bridge (`create_dm`) as the chosen
 * number, then sets it up like any bridged chat, which joins `@respond-io`.
 */
export async function openRespondIoChat(
  deps: {
    registry: ConnectedAccountRegistry;
    respondIo: RespondIoInboxRegistry;
    whatsapp: BridgeProvisioningClient;
    prepareChat: (account: ConnectedAccount, room: MatrixRoomId) => Promise<void>;
  },
  phone: string,
): Promise<NewRespondIoChat> {
  const switchedOn = await deps.respondIo.inboxes();
  const accounts = (await deps.registry.list()).filter(
    account => account.bridge.name === "whatsapp" && switchedOn.has(inboxIdOf("whatsapp", account.accountName)),
  );
  const logins = new Map(await Promise.all(accounts.map(async account => [account, await deps.whatsapp.logins(account.ownerId)] as const)));
  const number = numberForNewChat(accounts, switchedOn, logins);
  if (!number) return { refused: "no number switched on for Respond.io is connected to WhatsApp" };
  // The bridge answers a number WhatsApp does not know with an internal error, not "not found".
  const person = await deps.whatsapp
    .resolvePerson(number.account.ownerId, phone, true, number.loginId)
    .catch((error: Error) => {
      if (error instanceof WhatsAppChatRefusal) return { refused: error.message };
      if (error instanceof BridgeLoginError && error.notFound) return undefined;
      throw error;
    });
  if (person && "refused" in person) return person;
  if (!person?.dm_room_mxid) return { refused: "Contact is not on WhatsApp" };
  const room = person.dm_room_mxid as MatrixRoomId;
  await deps.prepareChat(number.account, room);
  console.log(`${room}: opened for Respond.io from ${number.inbox}`);
  return { room, inbox: number.inbox };
}

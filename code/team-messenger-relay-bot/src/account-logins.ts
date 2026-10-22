import type { BridgeLogin } from "./account-connection/bridge-provisioning-client.js";

/**
 * An account usually has one bridge login, but connecting another number
 * through the account's link adds a login beside the old one (2026-10-22:
 * «Main #1» got +13026180314 next to its logged-out +16463313251). The bridge
 * lists logins in random order, so every choice between them is made here, the
 * same way each time.
 */
function byId(logins: readonly BridgeLogin[]): BridgeLogin[] {
  return [...logins].sort((a, b) => a.id.localeCompare(b.id));
}

/** The login new chats are opened through and the account is shown as: a connected one when there is one. */
export function primaryLogin(logins: readonly BridgeLogin[]): BridgeLogin | undefined {
  const sorted = byId(logins);
  return sorted.find(login => !login.loggedOut) ?? sorted[0];
}

/**
 * The login staff messages in one chat go out through:
 *
 *   private chat ──> the login it belongs to (the bridge refuses any other as relay)
 *   group        ──> one of the account's logins in the group: the current relay
 *                    while it is connected, else a connected one, else any
 *
 * `loginsInChat` is undefined when the bridge does not say who is in the group;
 * then every login of the account is a candidate.
 */
export function relayLoginFor(
  logins: readonly BridgeLogin[],
  chat: { receiver: string | undefined; loginsInChat: readonly string[] | undefined },
  currentRelay: string | undefined,
): BridgeLogin | undefined {
  if (chat.receiver) return logins.find(login => login.id === chat.receiver);
  const candidates = chat.loginsInChat ? logins.filter(login => chat.loginsInChat!.includes(login.id)) : logins;
  return candidates.find(login => login.id === currentRelay && !login.loggedOut) ?? primaryLogin(candidates);
}

/**
 * An account holds one number. Connecting another number through the account's
 * link must not add it beside the first, logged out or not: the account would
 * then mix two numbers' chats. Returns the login already there when `incomingId`
 * is a different number, or undefined when the account is empty or it is the same number.
 */
export function heldByAnotherNumber(existing: readonly BridgeLogin[], incomingId: string): BridgeLogin | undefined {
  return existing.length && !existing.some(login => login.id === incomingId) ? primaryLogin(existing) : undefined;
}

/** What the connection page says when an account already holds another number. */
export function anotherNumberMessage(existing: BridgeLogin): string {
  return `В этом ящике уже есть номер ${existing.name}. Для нового номера создайте отдельный ящик в Directory.`;
}

/**
 * A group two of our inboxes are in (2026-10-22: «slava test» and «Andrey -
 * Personal») has one relay for both. Each inbox's pass used to set its own
 * number, so the last pass decided which number staff wrote from. The number
 * already set stays while it is another inbox's connected login in the group.
 */
export function anotherInboxRelays(
  ownLogins: readonly BridgeLogin[],
  chat: { receiver: string | undefined; loginsInChat: readonly string[] | undefined; relay: string | undefined },
  otherInboxesConnected: readonly string[],
): boolean {
  const relay = chat.relay;
  if (chat.receiver || !relay || ownLogins.some(login => login.id === relay)) return false;
  return otherInboxesConnected.includes(relay) && (!chat.loginsInChat || chat.loginsInChat.includes(relay));
}

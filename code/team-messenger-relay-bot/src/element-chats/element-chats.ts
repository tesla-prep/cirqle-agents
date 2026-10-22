import { setTimeout as sleep } from "node:timers/promises";

import { primaryLogin } from "../account-logins.js";
import {
  BridgeLoginError,
  type BridgeProvisioningClient,
  type ResolvedPerson,
} from "../account-connection/bridge-provisioning-client.js";
import type { ConnectedAccountRegistry } from "../connected-account-registry.js";
import { inboxIdOf, type InboxReaderRegistry } from "../inbox-readers.js";
import type { MatrixAppserviceClient } from "../matrix-client.js";
import { relayBotId, type BridgeName, type ConnectedAccount, type MatrixRoomId, type MatrixUserId } from "../matrix-ids.js";
import { channelNameMaxLength } from "../new-chat-room/new-channel.js";
import { personIdentifier } from "../new-chat-room/new-chat-commands.js";
import { isServiceUser } from "../staff-membership.js";
import type { TeamStaffRegistry } from "../team-staff-registry.js";
import {
  contactIdentifier,
  newChatUserId,
  newChatUserName,
  parseNewChatUserId,
  puppetContact,
  type NewChatUser,
} from "./new-chat-users.js";

/** One row of Element's people search. */
export interface DirectoryUser {
  user_id: MatrixUserId;
  display_name: string;
}

/** The person cannot have this chat; the message is shown to them. */
export class ElementChatRefusal extends Error {}

/** What Element's createRoom becomes: the bridge's room instead, or the room as asked (with work to do in it once it exists). */
export type RoomRequestOutcome =
  | { kind: "opened"; room: MatrixRoomId }
  | { kind: "create"; afterCreate?: (room: MatrixRoomId) => Promise<void> };

/** A WhatsApp inbox the person reads, with the spaces of its logins. */
interface ChannelInbox {
  account: ConnectedAccount;
  loginId: string;
  spaces: string[];
}

/** An invite of a contact into a room, as the homeserver delivered it. */
export interface ContactInvite {
  room: MatrixRoomId;
  invitee: MatrixUserId;
  inviter: MatrixUserId;
  isDirect: boolean;
}

const networkNames: Record<BridgeName, string> = { whatsapp: "WhatsApp", telegram: "Telegram" };
/** Element Web invites several people one request at a time; they become one group. */
const collectInvitesMs = 3_000;
/** How long a room handed over to a WhatsApp or Telegram chat stays, so its banner can be read. */
const keepMovedRoomMs = 60_000;

/**
 * Element's own buttons for new chats, for staff who write through relay:
 *
 *   «Start chat» / «Invite» search ──> contacts and typed numbers of every inbox the person reads,
 *                                      as @newchat_… users labelled "+1469… · Main #1"
 *   «Start chat» with one of them (createRoom, is_direct) ──> bridge create_dm through that inbox
 *                                      ──> the real chat comes back as the room Element created
 *   «New room» with them (createRoom) ──> bridge create_group ──> the group comes back the same way
 *   invite one into a room that exists:
 *     a WhatsApp/Telegram chat of that inbox ──> the account invites the real contact (the bridge adds them)
 *     any other room ──> a group (or chat) is created with everyone invited,
 *                        the room points to it (tombstone) and is emptied a minute later
 *
 * createRoom and the search reach the relay bot through nginx (client-api-proxy.ts);
 * invites arrive as appservice events, since the relay bot owns `@newchat_.*`.
 */
export class ElementChats {
  private readonly named = new Map<MatrixUserId, string>();
  private readonly collecting = new Map<MatrixRoomId, { inviter: MatrixUserId; isDirect: boolean; invitees: Set<MatrixUserId> }>();
  /** Public rooms waiting for the creator to say which number the channel is for. */
  private readonly askingForNumber = new Map<MatrixRoomId, { userId: MatrixUserId; name: string; inboxes: ChannelInbox[] }>();

  constructor(
    private readonly deps: {
      client: MatrixAppserviceClient;
      /** Acts as staff (Learning Center's appservice): hands a room over in its creator's name. */
      staffClient: MatrixAppserviceClient;
      serverName: string;
      adminRoom: MatrixRoomId;
      provisioning: Record<BridgeName, BridgeProvisioningClient>;
      registry: ConnectedAccountRegistry;
      staff: TeamStaffRegistry;
      readers: InboxReaderRegistry;
      /** Joins the owner to a chat the bridge opened and gives it relay and the inbox's readers. */
      prepareChat: (account: ConnectedAccount, room: MatrixRoomId) => Promise<void>;
    },
  ) {}

  /** Contacts matching `term` in every inbox `userId` reads; a phone number is looked up on the network. */
  async search(userId: MatrixUserId, term: string): Promise<DirectoryUser[]> {
    const query = term.trim();
    if (!query) return [];
    const found = new Map<MatrixUserId, string>();
    await Promise.all(
      (await this.accountsReadBy(userId)).map(async account => {
        const loginId = await this.connectedLoginId(account);
        if (!loginId) return;
        for (const [contact, name] of await this.contactsIn(account, loginId, query)) {
          const user = newChatUserId(contact, this.deps.serverName);
          if (user && !found.has(user)) found.set(user, name);
        }
      }),
    );
    await Promise.all([...found].map(([user, name]) => this.ensureNamed(user, name)));
    return [...found].map(([user_id, display_name]) => ({ user_id, display_name }));
  }

  private async contactsIn(account: ConnectedAccount, loginId: string, query: string): Promise<[NewChatUser, string][]> {
    const bridge = account.bridge.name;
    const provisioning = this.deps.provisioning[bridge];
    const contact = (identifier: string): NewChatUser => ({ bridge, accountName: account.accountName, identifier });
    const contacts: [NewChatUser, string][] = [];
    const typed = personIdentifier(query, bridge);
    const resolved = typed
      ? await provisioning.resolvePerson(account.ownerId, typed, false, loginId).catch(() => undefined)
      : undefined;
    if (typed && resolved) contacts.push([contact(typed), newChatUserName(resolved.name || typed, typed, account.displayName)]);
    if (query.replace(/^[+@]/, "").length < 2) return contacts;
    const people = await provisioning.searchPeople(account.ownerId, query, loginId).catch((error: Error) => {
      console.error(`${account.ownerId}: contact search failed`, error.message);
      return [];
    });
    for (const person of people.slice(0, 8)) {
      if (person.id === resolved?.id) continue;
      const number = numberOf(bridge, person);
      contacts.push([contact(contactIdentifier(bridge, person.id)), newChatUserName(person.name || number || person.id, number, account.displayName)]);
    }
    return contacts;
  }

  /**
   * A room Element is about to create:
   *
   *   contacts of one inbox invited ──> the bridge's chat or group comes back instead
   *   public, no contacts, the person reads a WhatsApp inbox ──> a WhatsApp channel with the room's name,
   *       through the inbox whose space it is created in, or the only one; with several, the room is
   *       created and the relay bot asks in it which number
   *   anything else ──> the homeserver creates the room as asked
   */
  async openRoom(
    userId: MatrixUserId,
    request: { invite: readonly string[]; isDirect: boolean; isPublic: boolean; name: string | undefined; parentSpace: string | undefined },
  ): Promise<RoomRequestOutcome> {
    const contacts: NewChatUser[] = [];
    for (const invitee of request.invite) {
      const contact = parseNewChatUserId(invitee, this.deps.serverName) ?? (await this.puppetInInbox(userId, invitee));
      if (contact) contacts.push(contact);
    }
    if (contacts.length) return { kind: "opened", room: await this.openChat(userId, contacts, request) };
    return request.isPublic ? this.channelFor(userId, request.name, request.parentSpace) : { kind: "create" };
  }

  private async openChat(
    userId: MatrixUserId,
    contacts: readonly NewChatUser[],
    request: { isDirect: boolean; name: string | undefined },
  ): Promise<MatrixRoomId> {
    const { account, loginId } = await this.accountFor(userId, contacts);
    const room = request.isDirect && contacts.length === 1
      ? await this.openPrivateChat(account, contacts[0]!, loginId)
      : await this.createGroup(account, contacts, request.name, loginId);
    await this.deps.prepareChat(account, room);
    await this.waitUntilJoined(room, userId, account.ownerId);
    console.log(`${userId} opened ${room} through ${account.ownerId}`);
    return room;
  }

  private async channelFor(userId: MatrixUserId, name: string | undefined, parentSpace: string | undefined): Promise<RoomRequestOutcome> {
    const inboxes = await this.whatsAppInboxesOf(userId);
    const inSpace = parentSpace ? inboxes.find(inbox => inbox.spaces.includes(parentSpace)) : undefined;
    // A public room in any other space, or for someone without a WhatsApp inbox, is just a room.
    if (!inboxes.length || (parentSpace && !inSpace)) return { kind: "create" };
    const title = name?.trim() ?? "";
    if (!title) throw new ElementChatRefusal("Укажите название канала");
    if (title.length > channelNameMaxLength) throw new ElementChatRefusal(`Название канала длиннее ${channelNameMaxLength} символов`);
    const inbox = inSpace ?? (inboxes.length === 1 ? inboxes[0] : undefined);
    if (inbox) return { kind: "opened", room: await this.openChannel(userId, inbox, title) };
    return { kind: "create", afterCreate: room => this.askForNumber(room, userId, title, inboxes) };
  }

  private async openChannel(userId: MatrixUserId, inbox: ChannelInbox, name: string): Promise<MatrixRoomId> {
    const created = await this.deps.provisioning.whatsapp.createChannel(inbox.account.ownerId, name, inbox.loginId);
    const room = created.mxid as MatrixRoomId;
    await this.deps.prepareChat(inbox.account, room);
    await this.waitUntilJoined(room, userId, inbox.account.ownerId);
    console.log(`${userId} created channel ${room} through ${inbox.account.ownerId}`);
    return room;
  }

  /** The person reads several WhatsApp inboxes: the relay bot asks once in the new room which number. */
  private async askForNumber(room: MatrixRoomId, userId: MatrixUserId, name: string, inboxes: ChannelInbox[]): Promise<void> {
    const bot = relayBotId(this.deps.serverName);
    await this.deps.staffClient.invite(room, bot, userId);
    await this.deps.client.join(room);
    this.askingForNumber.set(room, { userId, name, inboxes });
    const choices = inboxes.map((inbox, index) => `${index + 1} — ${inbox.account.displayName}`);
    await this.deps.client.sendNotice(room, [`С какого номера создать канал WhatsApp «${name}»? Ответьте цифрой:`, ...choices].join("\n"), bot);
  }

  isAskingForNumber(room: MatrixRoomId): boolean {
    return this.askingForNumber.has(room);
  }

  /** The creator's answer: the channel is created through that number and the room points to it. */
  async answerNumber(room: MatrixRoomId, sender: MatrixUserId, text: string): Promise<void> {
    const asked = this.askingForNumber.get(room);
    if (!asked || sender !== asked.userId) return;
    const bot = relayBotId(this.deps.serverName);
    const inbox = asked.inboxes[Number(text.trim()) - 1];
    if (!inbox) {
      await this.deps.client.sendNotice(room, `Ответьте цифрой от 1 до ${asked.inboxes.length}.`, bot);
      return;
    }
    this.askingForNumber.delete(room);
    try {
      const channel = await this.openChannel(asked.userId, inbox, asked.name);
      await this.handOver(room, asked.userId, channel, "Канал WhatsApp создан");
      await this.deps.client.leave(room, bot).catch(() => undefined);
    } catch (error) {
      const reason = error instanceof ElementChatRefusal || error instanceof BridgeLoginError ? error.message : "внутренняя ошибка";
      console.error(`${room}: creating a channel for ${asked.userId} failed`, error instanceof Error ? error.message : error);
      await this.deps.client.sendNotice(room, `Не получилось: ${reason}`, bot).catch(() => undefined);
    }
  }

  /** The room points to `target` in its creator's name, and is emptied a minute later. */
  private async handOver(room: MatrixRoomId, creator: MatrixUserId, target: MatrixRoomId, body: string): Promise<void> {
    const members = await this.deps.staffClient.members(room, creator);
    await this.deps.staffClient.sendState(room, "m.room.tombstone", "", { body, replacement_room: target }, creator);
    console.log(`${creator} moved ${room} to ${target}`);
    setTimeout(() => void this.empty(room, members.map(member => member.userId)), keepMovedRoomMs);
  }

  private async whatsAppInboxesOf(userId: MatrixUserId): Promise<ChannelInbox[]> {
    const inboxes: ChannelInbox[] = [];
    for (const account of await this.accountsReadBy(userId)) {
      if (account.bridge.name !== "whatsapp") continue;
      const logins = await this.deps.provisioning.whatsapp.logins(account.ownerId);
      const login = primaryLogin(logins);
      if (!login || login.loggedOut) continue;
      inboxes.push({ account, loginId: login.id, spaces: logins.flatMap(entry => (entry.spaceRoom ? [entry.spaceRoom] : [])) });
    }
    return inboxes;
  }

  /** A contact invited into a room that already exists (Element Web creates rooms first and invites after). */
  async handleInvite(invite: ContactInvite): Promise<void> {
    const contact = parseNewChatUserId(invite.invitee, this.deps.serverName);
    if (!contact) return;
    const owner = (await this.accountsReadBy(invite.inviter)).find(
      account => account.bridge.name === contact.bridge && account.accountName === contact.accountName,
    )?.ownerId;
    const chatState = owner ? await this.deps.client.roomState(invite.room, owner).catch(() => undefined) : undefined;
    if (chatState?.some(event => event.type === "m.bridge")) {
      await this.inviteIntoChat(invite, contact, owner!);
      return;
    }
    const pending = this.collecting.get(invite.room);
    if (pending) {
      pending.invitees.add(invite.invitee);
      return;
    }
    this.collecting.set(invite.room, { inviter: invite.inviter, isDirect: invite.isDirect, invitees: new Set([invite.invitee]) });
    await sleep(collectInvitesMs);
    const collected = this.collecting.get(invite.room)!;
    this.collecting.delete(invite.room);
    await this.moveRoom(invite.room, collected.inviter, collected.isDirect, [...collected.invitees]);
  }

  /** In a chat of the contact's inbox: the account invites the real contact and the bridge adds them. */
  private async inviteIntoChat(invite: ContactInvite, contact: NewChatUser, owner: MatrixUserId): Promise<void> {
    let outcome = "";
    try {
      const account = (await this.deps.registry.list()).find(entry => entry.ownerId === owner)!;
      const loginId = await this.connectedLoginId(account);
      const person = loginId
        ? await this.deps.provisioning[contact.bridge].resolvePerson(owner, contact.identifier, false, loginId)
        : undefined;
      if (!person?.mxid) outcome = `${contact.identifier} не найден`;
      else await this.deps.client.invite(invite.room, person.mxid as MatrixUserId, owner);
    } catch (error) {
      outcome = error instanceof BridgeLoginError ? error.message : "не получилось";
      console.error(`${invite.room}: inviting ${contact.identifier} failed`, error instanceof Error ? error.message : error);
    }
    // Nothing is posted in the chat itself: it would reach WhatsApp or Telegram.
    await this.deps.client.leave(invite.room, invite.invitee, outcome || undefined).catch(() => undefined);
    console.log(`${invite.room}: ${invite.inviter} invited ${contact.identifier}${outcome ? `: ${outcome}` : ""}`);
  }

  /**
   * A room staff made in Element, now with contacts invited: the bridge creates
   * the chat or group, the creator's room points to it, and a minute later it is emptied.
   */
  private async moveRoom(room: MatrixRoomId, inviter: MatrixUserId, isDirect: boolean, invitees: MatrixUserId[]): Promise<void> {
    const { client } = this.deps;
    const say = (text: string) => client.sendNotice(room, text, invitees[0]!).catch(() => "");
    for (const invitee of invitees) await client.join(room, invitee).catch(() => undefined);
    try {
      const contacts = invitees.map(invitee => parseNewChatUserId(invitee, this.deps.serverName)!);
      const { account, loginId } = await this.accountFor(inviter, contacts);
      const name = await client.stateEvent(room, "m.room.name", "", invitees[0]!).catch(() => undefined);
      const roomName = name && typeof name === "object" && !Array.isArray(name) && typeof name.name === "string" ? name.name : undefined;
      const chat = isDirect && contacts.length === 1
        ? await this.openPrivateChat(account, contacts[0]!, loginId)
        : await this.createGroup(account, contacts, roomName, loginId);
      await this.deps.prepareChat(account, chat);
      await this.waitUntilJoined(chat, inviter, account.ownerId);
      const members = await client.members(room, invitees[0]!);
      const tombstone = { body: `Чат в ${networkNames[account.bridge.name]} открыт`, replacement_room: chat };
      await this.deps.staffClient.sendState(room, "m.room.tombstone", "", tombstone, inviter).catch(async error => {
        console.error(`${room}: tombstone failed`, error instanceof Error ? error.message : error);
        await say(`Чат открыт: https://matrix.to/#/${chat}`);
      });
      console.log(`${inviter} moved ${room} to ${chat} through ${account.ownerId}`);
      for (const invitee of invitees) await client.leave(room, invitee).catch(() => undefined);
      setTimeout(() => void this.empty(room, members.map(member => member.userId)), keepMovedRoomMs);
    } catch (error) {
      const reason = error instanceof ElementChatRefusal || error instanceof BridgeLoginError ? error.message : "внутренняя ошибка";
      console.error(`${room}: opening a chat for ${inviter} failed`, error instanceof Error ? error.message : error);
      await say(`Не получилось: ${reason}`);
      for (const invitee of invitees) await client.leave(room, invitee).catch(() => undefined);
    }
  }

  /** Takes every local person out of a room that was handed over, which removes it for everyone. */
  private async empty(room: MatrixRoomId, members: MatrixUserId[]): Promise<void> {
    for (const userId of members) {
      if (!userId.endsWith(`:${this.deps.serverName}`) || isServiceUser(userId) || userId.startsWith("@newchat_")) continue;
      await this.deps.client.sendText(this.deps.adminRoom, `!admin users force-leave-room ${userId} ${room}`).catch(() => undefined);
    }
    console.log(`${room}: emptied after the move`);
  }

  private async openPrivateChat(account: ConnectedAccount, contact: NewChatUser, loginId: string): Promise<MatrixRoomId> {
    const person = await this.deps.provisioning[account.bridge.name].resolvePerson(account.ownerId, contact.identifier, true, loginId);
    if (!person?.dm_room_mxid) throw new ElementChatRefusal(`${contact.identifier} не найден в ${networkNames[account.bridge.name]}`);
    return person.dm_room_mxid as MatrixRoomId;
  }

  private async createGroup(
    account: ConnectedAccount,
    contacts: readonly NewChatUser[],
    name: string | undefined,
    loginId: string,
  ): Promise<MatrixRoomId> {
    const provisioning = this.deps.provisioning[account.bridge.name];
    const people = await Promise.all(contacts.map(contact => provisioning.resolvePerson(account.ownerId, contact.identifier, false, loginId)));
    const missing = contacts.filter((_, index) => !people[index]).map(contact => contact.identifier);
    if (missing.length) throw new ElementChatRefusal(`не найдены в ${networkNames[account.bridge.name]}: ${missing.join(", ")}`);
    const group = await provisioning.createGroup(
      account.ownerId,
      { name: name?.trim() || "Группа", participants: people.map(person => person!.mxid ?? person!.id) },
      loginId,
    );
    return group.mxid as MatrixRoomId;
  }

  /**
   * A contact Element offered without an inbox goes through the person's only
   * connected inbox of that messenger; with several, they must pick the line that names one.
   */
  private async puppetInInbox(userId: MatrixUserId, invitee: string): Promise<NewChatUser | undefined> {
    const puppet = puppetContact(invitee, this.deps.serverName);
    if (!puppet) return undefined;
    const inboxes: ConnectedAccount[] = [];
    for (const account of await this.accountsReadBy(userId)) {
      if (account.bridge.name === puppet.bridge && (await this.connectedLoginId(account))) inboxes.push(account);
    }
    if (inboxes.length !== 1) {
      throw new ElementChatRefusal(`Выберите в поиске строку с названием ящика: с какого номера ${networkNames[puppet.bridge]} писать`);
    }
    return { bridge: puppet.bridge, accountName: inboxes[0]!.accountName, identifier: puppet.identifier };
  }

  /** The one inbox all `contacts` belong to, which `userId` must read and which must be connected. */
  private async accountFor(userId: MatrixUserId, contacts: readonly NewChatUser[]): Promise<{ account: ConnectedAccount; loginId: string }> {
    const first = contacts[0]!;
    if (contacts.some(contact => contact.bridge !== first.bridge || contact.accountName !== first.accountName)) {
      throw new ElementChatRefusal("Все участники должны быть из одного ящика");
    }
    const account = (await this.accountsReadBy(userId)).find(
      entry => entry.bridge.name === first.bridge && entry.accountName === first.accountName,
    );
    if (!account) throw new ElementChatRefusal("У вас нет доступа к этому ящику");
    const loginId = await this.connectedLoginId(account);
    if (!loginId) throw new ElementChatRefusal(`${account.displayName}: номер не подключён`);
    return { account, loginId };
  }

  /** The inboxes a staff member reads (inbox-readers.ts); none for anyone else. */
  private async accountsReadBy(userId: MatrixUserId): Promise<ConnectedAccount[]> {
    if (!(await this.deps.staff.list()).includes(userId)) return [];
    const accounts = await this.deps.registry.list();
    const readers = await this.deps.readers.readers(accounts.map(account => inboxIdOf(account.bridge.name, account.accountName)));
    return accounts.filter(account => readers.get(inboxIdOf(account.bridge.name, account.accountName))?.includes(userId));
  }

  private async connectedLoginId(account: ConnectedAccount): Promise<string | undefined> {
    const login = primaryLogin(await this.deps.provisioning[account.bridge.name].logins(account.ownerId));
    return login && !login.loggedOut ? login.id : undefined;
  }

  /** Element checks that an invited user exists, and shows its name. */
  private async ensureNamed(userId: MatrixUserId, name: string): Promise<void> {
    if (this.named.get(userId) === name) return;
    await this.deps.client.ensureUser(userId);
    await this.deps.client.setDisplayName(userId, name);
    this.named.set(userId, name);
  }

  /** Element opens the room it gets back, so the person must already be in it. */
  private async waitUntilJoined(room: MatrixRoomId, userId: MatrixUserId, owner: MatrixUserId): Promise<void> {
    for (let attempt = 0; attempt < 40; attempt++) {
      const members = await this.deps.client.members(room, owner).catch(() => []);
      if (members.some(member => member.userId === userId && member.membership === "join")) return;
      await sleep(500);
    }
    console.error(`${room}: ${userId} has not joined after 20 s`);
  }
}

/** The contact's phone number when the bridge knows it. */
function numberOf(bridge: BridgeName, person: ResolvedPerson): string | undefined {
  const phone = person.identifiers?.find(identifier => identifier.startsWith("tel:"))?.slice(4);
  if (phone) return phone;
  return bridge === "whatsapp" && /^\d{7,15}$/.test(person.id) ? `+${person.id}` : undefined;
}

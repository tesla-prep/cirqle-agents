import { setTimeout as sleep } from "node:timers/promises";

import { primaryLogin } from "../account-logins.js";
import { BridgeLoginError, type BridgeProvisioningClient } from "../account-connection/bridge-provisioning-client.js";
import { restricted, WhatsAppChatRefusal } from "../whatsapp-first-chats.js";
import type { ConnectedAccountRegistry } from "../connected-account-registry.js";
import type { ContactBook } from "../contact-book.js";
import { inboxIdOf, type InboxReaderRegistry } from "../inbox-readers.js";
import type { MatrixAppserviceClient } from "../matrix-client.js";
import {
  bridgeFor,
  parseAccountOwnerId,
  relayBotId,
  type BridgeName,
  type ConnectedAccount,
  type MatrixRoomId,
  type MatrixUserId,
} from "../matrix-ids.js";
import { isServiceUser, type RoomMember } from "../staff-membership.js";
import type { TeamStaffRegistry } from "../team-staff-registry.js";
import { bridgeAnswer, type AppserviceEventWaiter, type BridgeAnswer } from "./bridge-answers.js";
import {
  contactIdentifier,
  newChatUserId,
  newChatUserName,
  numberOf,
  parseNewChatUserId,
  personIdentifier,
  puppetContact,
  type NewChatUser,
} from "./new-chat-users.js";
import { inboxBook, type PhoneBookEntry } from "./inbox-book.js";
import { canWriteInRoom, connectedWhatsAppNumbers, isWhatsAppAdmin, isWhatsAppGroup, membershipIn, powerLevelsSchema, userLevel, whatsAppAdminLevel, whatsAppNumbersIn } from "./whatsapp-group-numbers.js";

/** One row of Element's people search. */
export interface DirectoryUser {
  user_id: MatrixUserId;
  display_name: string;
}

/** The person cannot have this chat or action; the message is shown to them. */
export class ElementChatRefusal extends Error {
  constructor(
    message: string,
    /** The HTTP status the client API answers with. */
    readonly status = 400,
  ) {
    super(message);
  }
}

/**
 * What Element's createRoom becomes: the bridge's room instead, or the room as
 * asked (with work to do in it once it exists). `privately`: created as a
 * private room whatever Element asked, without an address or a directory entry.
 */
export type RoomRequestOutcome =
  | { kind: "opened"; room: MatrixRoomId }
  | { kind: "create"; afterCreate?: (room: MatrixRoomId) => Promise<void>; privately?: boolean };

/**
 * How adding a contact to a group ended, on the contact's `@newchat_…` leave
 * event (`com.cirqle.add_member`), so CIRQLE Messenger can say so:
 * `added` once WhatsApp or Telegram accepted, `failed` with a reason, or
 * `unknown` when the bridge has not answered within a minute.
 */
export interface AddMemberOutcome {
  outcome: "added" | "failed" | "unknown";
  contact: string;
  /** The contact's bridge user, once known. */
  member?: string;
  error?: "not_found" | "privacy" | "recently_left" | "already_member" | "not_admin" | "not_connected" | "failed";
  /** Shown to staff as is. */
  message?: string;
}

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
/** How long the bridge gets to answer adding someone to a group or leaving it. */
const bridgeAnswerMs = 60_000;
/** WhatsApp limits a channel name to 100 characters. */
const channelNameMaxLength = 100;
/** Element Web invites several people one request at a time; they become one group. */
const collectInvitesMs = 3_000;
/** How long a room handed over to a WhatsApp or Telegram chat stays, so its banner can be read. */
const keepMovedRoomMs = 60_000;
/** How long «Make group admin» waits for the room to show the new role. */
const groupAdminShownMs = 20_000;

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
      /** The shared contact book «New chat» lists on every number (contact-book.ts). */
      book: Pick<ContactBook, "list">;
      /** Joins the owner to a chat the bridge opened and gives it relay and the inbox's readers. */
      prepareChat: (account: ConnectedAccount, room: MatrixRoomId) => Promise<void>;
      /** What the homeserver pushes to the relay bot, such as the bridges' answers to the owners' events. */
      events: AppserviceEventWaiter;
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
    // A typed number or username is that one person only: the number's own phone book is not searched for it (VLA-864).
    const typed = personIdentifier(query, bridge);
    if (typed) {
      // Only the chosen inbox resolves a typed WhatsApp number when the chat opens.
      if (bridge === "whatsapp") return [[contact(typed), newChatUserName(typed, typed, account.displayName)]];
      const resolved = await provisioning.resolvePerson(account.ownerId, typed, false, loginId).catch(() => undefined);
      return resolved ? [[contact(typed), newChatUserName(resolved.name || typed, typed, account.displayName)]] : [];
    }
    if (query.replace(/^[+@]/, "").length < 2) return [];
    const people = await provisioning.searchPeople(account.ownerId, query, loginId).catch((error: Error) => {
      console.error(`${account.ownerId}: contact search failed`, error.message);
      return [];
    });
    return people.slice(0, 8).map((person): [NewChatUser, string] => {
      const number = numberOf(bridge, person);
      return [contact(contactIdentifier(bridge, person.id)), newChatUserName(person.name || number || person.id, number, account.displayName)];
    });
  }

  /** The shared contact book as contacts of one inbox the person reads (inbox-book.ts). */
  async phoneBook(userId: MatrixUserId, bridge: BridgeName, accountName: string): Promise<PhoneBookEntry[]> {
    await this.connectedInbox(userId, bridge, accountName);
    return inboxBook(await this.deps.book.list(), bridge, accountName, this.deps.serverName);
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
    if (!title) throw new ElementChatRefusal("Give the channel a name");
    if (title.length > channelNameMaxLength) throw new ElementChatRefusal(`A channel name can be at most ${channelNameMaxLength} characters`);
    const inbox = inSpace ?? (inboxes.length === 1 ? inboxes[0] : undefined);
    if (inbox) return { kind: "opened", room: await this.openChannel(userId, inbox, title) };
    // The room only carries the question, so it never becomes a public room with an address.
    return { kind: "create", privately: true, afterCreate: room => this.askForNumber(room, userId, title, inboxes) };
  }

  private async openChannel(userId: MatrixUserId, inbox: ChannelInbox, name: string): Promise<MatrixRoomId> {
    const created = await this.deps.provisioning.whatsapp.createChannel(inbox.account.ownerId, name, inbox.loginId).catch((error: Error) => {
      // The bridge answers every refusal from WhatsApp with "Internal error creating group".
      console.error(`${inbox.account.ownerId}: creating channel «${name}» failed`, error.message);
      throw new ElementChatRefusal(channelRefusal(inbox.account.displayName));
    });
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
    await this.deps.client.sendNotice(room, [`Which number should create the WhatsApp channel «${name}»? Answer with its digit:`, ...choices].join("\n"), bot);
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
      await this.deps.client.sendNotice(room, `Answer with a digit from 1 to ${asked.inboxes.length}.`, bot);
      return;
    }
    this.askingForNumber.delete(room);
    try {
      const channel = await this.openChannel(asked.userId, inbox, asked.name);
      await this.handOver(room, asked.userId, channel, "WhatsApp channel created");
      await this.deps.client.leave(room, bot).catch(() => undefined);
    } catch (error) {
      const reason = error instanceof ElementChatRefusal || error instanceof BridgeLoginError ? error.message : "Something went wrong. Try again later.";
      console.error(`${room}: creating a channel for ${asked.userId} failed`, error instanceof Error ? error.message : error);
      await this.deps.client.sendNotice(room, `${reason}\nThis room closes in a minute.`, bot).catch(() => undefined);
      const members = await this.deps.client.members(room, bot).catch(() => []);
      setTimeout(() => {
        void this.empty(room, members.map(member => member.userId)).then(() => this.deps.client.leave(room, bot).catch(() => undefined));
      }, keepMovedRoomMs);
    }
  }

  /**
   * «Leave group» (decided 2026-10-24, option B): the number leaves the
   * WhatsApp group for everyone who reads it. The owner sends the bridge
   * `com.beeper.delete_chat` with `com.cirqle.keep_on_phone`: our bridge build
   * leaves the group and keeps the chat on the phone, like WhatsApp's «Exit
   * group», then deletes the portal, which takes everyone out of the room. The
   * owner is no longer in it, so reconciliation never brings staff back.
   *
   * Anyone who reads the number may do it; CIRQLE Messenger asks to confirm.
   * A group another of our numbers is also in is refused: the bridge would
   * keep the room for that number, and staff of both would be left guessing.
   */
  async leaveGroup(userId: MatrixUserId, room: MatrixRoomId): Promise<void> {
    const accounts = (await this.accountsReadBy(userId)).filter(account => account.bridge.name === "whatsapp");
    let owner: MatrixUserId | undefined;
    let members: RoomMember[] = [];
    for (const account of accounts) {
      members = await this.deps.client.members(room, account.ownerId).catch(() => []);
      if (members.some(member => member.userId === account.ownerId && member.membership === "join")) {
        owner = account.ownerId;
        break;
      }
    }
    if (!owner) throw new ElementChatRefusal("None of your WhatsApp numbers is in this chat", 403);
    const chatId = await this.deps.client.bridgedChatId(room, owner);
    if (!chatId?.endsWith("@g.us")) {
      throw new ElementChatRefusal(chatId?.endsWith("@newsletter") ? "WhatsApp channels can't be left from CIRQLE" : "Only WhatsApp groups can be left");
    }
    const registered = await this.deps.registry.list();
    const otherNumbers = members
      .filter(member => member.membership === "join" && member.userId !== owner && parseAccountOwnerId(member.userId, this.deps.serverName)?.bridge === "whatsapp")
      .map(member => registered.find(account => account.ownerId === member.userId)?.displayName ?? member.userId);
    if (otherNumbers.length) {
      throw new ElementChatRefusal(`Another CIRQLE number is in this group too (${otherNumbers.join(", ")}). Leave it on the phone of the number that should go.`, 409);
    }
    // The bridge answers only a failure; success shows as the owner taken out of the room.
    const sent: { id?: string } = {};
    const early: BridgeAnswer[] = [];
    const settled = this.deps.events.next(event => {
      if (event.room_id !== room) return false;
      if (event.type === "m.room.member" && event.state_key === owner && event.content.membership !== "join") return true;
      const answer = bridgeAnswer(event);
      if (!answer || answer.ok) return false;
      if (sent.id === undefined) early.push(answer);
      return answer.eventId === sent.id;
    }, bridgeAnswerMs);
    sent.id = await this.deps.client.sendEvent(room, "com.beeper.delete_chat", { "com.cirqle.keep_on_phone": true }, owner);
    const failedEarly = early.find(answer => answer.eventId === sent.id);
    const event = failedEarly ? undefined : await settled;
    const failure = failedEarly ?? (event ? bridgeAnswer(event) : undefined);
    if (failure) {
      throw new ElementChatRefusal(`WhatsApp didn't let the number leave the group: ${failure.message ?? failure.internalError ?? "no reason given"}`, 502);
    }
    if (!event) throw new ElementChatRefusal("WhatsApp has not answered within a minute. Check the chat list in a while.", 504);
    console.log(`${userId} made ${owner} leave ${room}`);
  }

  /**
   * «Make group admin» / «Dismiss as admin» (VLA-214): one of our numbers that
   * is an admin of the WhatsApp group, and that the person reads, promotes or
   * demotes `participant` (a member's ghost, or another of our numbers)
   * through our bridge build, which refuses what WhatsApp would and puts the
   * new role in the room's power levels. Answers once WhatsApp accepted and the
   * room shows the role, or after 20 s of not showing it.
   */
  async setGroupAdmin(userId: MatrixUserId, room: MatrixRoomId, participant: MatrixUserId, admin: boolean): Promise<void> {
    const { state, inRoom } = await whatsAppNumbersIn(this.deps.client, await this.accountsReadBy(userId), room);
    if (!inRoom.length) throw new ElementChatRefusal("None of your WhatsApp numbers is in this chat", 403);
    if (!isWhatsAppGroup(state)) throw new ElementChatRefusal("Only WhatsApp groups have admins");
    if (inRoom.some(account => account.ownerId === participant)) throw new ElementChatRefusal("The number can't change its own admin role");
    const isWhatsAppMember = participant.startsWith("@whatsapp_") || parseAccountOwnerId(participant, this.deps.serverName)?.bridge === "whatsapp";
    if (!isWhatsAppMember || membershipIn(state, participant) !== "join") throw new ElementChatRefusal("They are not in this WhatsApp group");
    const admins = inRoom.filter(account => isWhatsAppAdmin(state, account.ownerId));
    if (!admins.length) throw new ElementChatRefusal("The number is not an admin of this group", 403);
    let acting: { account: ConnectedAccount; loginId: string } | undefined;
    for (const account of admins) {
      const loginId = await this.connectedLoginId(account);
      if (loginId) {
        acting = { account, loginId };
        break;
      }
    }
    if (!acting) throw new ElementChatRefusal(`${admins[0]!.displayName} is not connected to WhatsApp`, 403);
    const owner = acting.account.ownerId;
    await this.deps.provisioning.whatsapp.setGroupAdmin(owner, acting.loginId, { room, participant, admin }).catch(bridgeRefusal);
    console.log(`${userId} ${admin ? "made" : "dismissed"} ${participant} ${admin ? "an admin of" : "as admin of"} ${room} through ${owner}`);
    for (let waited = 0; waited < groupAdminShownMs; waited += 1000) {
      const levels = powerLevelsSchema.safeParse(await this.deps.client.stateEvent(room, "m.room.power_levels", "", owner).catch(() => undefined));
      if (levels.success && (userLevel(levels.data, participant) >= whatsAppAdminLevel) === admin) return;
      await sleep(1000);
    }
    console.error(`${room}: the new role of ${participant} is not shown after 20 s`);
  }

  /**
   * «Invite to group via link» (VLA-1722) of a WhatsApp group or community from our bridge build, as a connected number
   * the person reads, an admin when there is one (WhatsApp gives members the link only in some groups); reset needs an admin.
   */
  async inviteLink(userId: MatrixUserId, room: MatrixRoomId, reset: boolean): Promise<string> {
    const { state, inRoom } = await whatsAppNumbersIn(this.deps.client, await this.accountsReadBy(userId), room);
    if (!inRoom.length) throw new ElementChatRefusal("None of your WhatsApp numbers is in this chat", 403);
    if (!isWhatsAppGroup(state)) throw new ElementChatRefusal("Only WhatsApp groups and communities have invite links");
    const connected = await connectedWhatsAppNumbers(inRoom, account => this.connectedLoginId(account));
    if (!connected.length) throw new ElementChatRefusal("Your numbers in this group are not connected to WhatsApp", 403);
    const admin = connected.find(({ account }) => isWhatsAppAdmin(state, account.ownerId));
    if (reset && !admin) throw new ElementChatRefusal("Only a group admin can reset the link, and none of your numbers here is one", 403);
    const { account, loginId } = admin ?? connected[0]!;
    const link = await this.deps.provisioning.whatsapp.inviteLink(account.ownerId, loginId, { room, reset }).catch(bridgeRefusal);
    console.log(`${userId} ${reset ? "reset" : "got"} the invite link of ${room} through ${account.ownerId}`);
    return link;
  }

  async shareGroupHistory(userId: MatrixUserId, room: MatrixRoomId, participant: MatrixUserId, joinedAt: number): Promise<void> {
    const { state, inRoom } = await whatsAppNumbersIn(this.deps.client, await this.accountsReadBy(userId), room);
    if (!inRoom.length) throw new ElementChatRefusal("None of your WhatsApp numbers is in this chat", 403);
    if (!isWhatsAppGroup(state, bridgeFor("whatsapp", this.deps.serverName).botId) ||
        state.some(event => event.type === "m.room.create" && event.content.type === "m.space")) {
      throw new ElementChatRefusal("History can only be shared in WhatsApp groups");
    }
    if (!canWriteInRoom(state, userId)) throw new ElementChatRefusal("You can't write in this group", 403);
    if (puppetContact(participant, this.deps.serverName)?.bridge !== "whatsapp" || membershipIn(state, participant) !== "join") {
      throw new ElementChatRefusal("They are not in this WhatsApp group");
    }
    const connected = await connectedWhatsAppNumbers(inRoom, account => this.connectedLoginId(account));
    const acting = connected.find(({ account }) => isWhatsAppAdmin(state, account.ownerId)) ?? connected[0];
    if (!acting) throw new ElementChatRefusal("Your numbers in this group are not connected to WhatsApp", 403);
    await this.deps.provisioning.whatsapp.shareGroupHistory(acting.account.ownerId, acting.loginId, { room, participant, joinedAt });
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

  /**
   * In a chat of the contact's inbox: the account invites the real contact,
   * the bridge adds them on WhatsApp or Telegram and answers with a status.
   * The contact's `@newchat_…` user then leaves with the outcome
   * (`com.cirqle.add_member`, see AddMemberOutcome; failures also as the
   * reason). Nothing is posted in the chat itself: it would reach WhatsApp or Telegram.
   */
  private async inviteIntoChat(invite: ContactInvite, contact: NewChatUser, owner: MatrixUserId): Promise<void> {
    const outcome = await this.addMember(invite.room, contact, owner).catch((error: Error): AddMemberOutcome => {
      console.error(`${invite.room}: inviting ${contact.identifier} failed`, error.message);
      const message = error instanceof BridgeLoginError ? error.message : "Something went wrong. Try again later.";
      return { outcome: "failed", contact: contact.identifier, error: "failed", message };
    });
    const content = {
      membership: "leave",
      ...(outcome.outcome === "failed" && outcome.message ? { reason: outcome.message } : {}),
      "com.cirqle.add_member": { ...outcome },
    };
    await this.deps.client.sendState(invite.room, "m.room.member", invite.invitee, content, invite.invitee).catch(async (error: Error) => {
      console.error(`${invite.room}: telling the outcome as ${invite.invitee} failed`, error.message);
      await this.deps.client.leave(invite.room, invite.invitee, outcome.message).catch(() => undefined);
    });
    console.log(`${invite.room}: ${invite.inviter} added ${contact.identifier}: ${outcome.outcome}${outcome.message ? ` (${outcome.message})` : ""}`);
  }

  private async addMember(room: MatrixRoomId, contact: NewChatUser, owner: MatrixUserId): Promise<AddMemberOutcome> {
    const network = networkNames[contact.bridge];
    const account = (await this.deps.registry.list()).find(entry => entry.ownerId === owner)!;
    const loginId = await this.connectedLoginId(account);
    if (!loginId) {
      return { outcome: "failed", contact: contact.identifier, error: "not_connected", message: `${account.displayName} is not connected to ${network}` };
    }
    const person = await this.deps.provisioning[contact.bridge].resolvePerson(owner, contact.identifier, false, loginId);
    if (!person?.mxid) {
      return { outcome: "failed", contact: contact.identifier, error: "not_found", message: `${contact.identifier} is not on ${network}` };
    }
    const member = person.mxid as MatrixUserId;
    // Matrix refuses to invite someone already in the room, so the bridge never gets asked.
    if ((await this.deps.client.members(room, owner)).some(entry => entry.userId === member && entry.membership === "join")) {
      return { outcome: "failed", contact: contact.identifier, member, error: "already_member", message: "They are already in this group." };
    }
    // The bridge answers the owner's invite event; its id is known only once the invite is back.
    let inviteId: string | undefined;
    const answered = this.deps.events.next(event => {
      if (event.room_id !== room) return false;
      if (event.type === "m.room.member" && event.state_key === member && event.sender === owner && event.content.membership === "invite") {
        inviteId = event.event_id;
        return false;
      }
      return inviteId !== undefined && bridgeAnswer(event)?.eventId === inviteId;
    }, bridgeAnswerMs);
    await this.deps.client.invite(room, member, owner);
    const status = await answered;
    return addMemberOutcome(contact.identifier, member, status ? bridgeAnswer(status) : undefined);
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
      const tombstone = { body: `Chat opened in ${networkNames[account.bridge.name]}`, replacement_room: chat };
      await this.deps.staffClient.sendState(room, "m.room.tombstone", "", tombstone, inviter).catch(async error => {
        console.error(`${room}: tombstone failed`, error instanceof Error ? error.message : error);
        await say(`Chat opened: https://matrix.to/#/${chat}`);
      });
      console.log(`${inviter} moved ${room} to ${chat} through ${account.ownerId}`);
      for (const invitee of invitees) await client.leave(room, invitee).catch(() => undefined);
      setTimeout(() => void this.empty(room, members.map(member => member.userId)), keepMovedRoomMs);
    } catch (error) {
      const reason = error instanceof ElementChatRefusal || error instanceof BridgeLoginError ? error.message : "Something went wrong. Try again later.";
      console.error(`${room}: opening a chat for ${inviter} failed`, error instanceof Error ? error.message : error);
      await say(reason);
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
    const person = await this.deps.provisioning[account.bridge.name].resolvePerson(account.ownerId, contact.identifier, true, loginId)
      .catch((error: Error) => {
        if (error instanceof WhatsAppChatRefusal) throw new ElementChatRefusal(error.message, 409);
        throw error;
      });
    if (!person?.dm_room_mxid) throw new ElementChatRefusal(`${contact.identifier} is not on ${networkNames[account.bridge.name]}`);
    return person.dm_room_mxid as MatrixRoomId;
  }

  private async createGroup(
    account: ConnectedAccount,
    contacts: readonly NewChatUser[],
    name: string | undefined,
    loginId: string,
  ): Promise<MatrixRoomId> {
    const provisioning = this.deps.provisioning[account.bridge.name];
    if (account.bridge.name === "whatsapp") {
      const login = (await provisioning.logins(account.ownerId)).find(item => item.id === loginId);
      if (!login || login.loggedOut || restricted(login)) throw new ElementChatRefusal("WhatsApp group creation is unavailable");
      contacts = [...new Map(contacts.map(contact => [contact.identifier, contact])).values()];
    }
    const people = await Promise.all(contacts.map(contact => provisioning.resolvePerson(account.ownerId, contact.identifier, false, loginId)));
    const missing = contacts.filter((_, index) => !people[index]).map(contact => contact.identifier);
    if (missing.length) throw new ElementChatRefusal(`Not on ${networkNames[account.bridge.name]}: ${missing.join(", ")}`);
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
      throw new ElementChatRefusal(`Pick the line that names a number in the search: which ${networkNames[puppet.bridge]} number to write from`);
    }
    return { bridge: puppet.bridge, accountName: inboxes[0]!.accountName, identifier: puppet.identifier };
  }

  /** The one inbox all `contacts` belong to, which `userId` must read and which must be connected. */
  private async accountFor(userId: MatrixUserId, contacts: readonly NewChatUser[]): Promise<{ account: ConnectedAccount; loginId: string }> {
    const first = contacts[0]!;
    if (contacts.some(contact => contact.bridge !== first.bridge || contact.accountName !== first.accountName)) {
      throw new ElementChatRefusal("Everyone must be from the same number");
    }
    return this.connectedInbox(userId, first.bridge, first.accountName);
  }

  /** One inbox `userId` reads, with the login it writes from. */
  private async connectedInbox(userId: MatrixUserId, bridge: BridgeName, accountName: string): Promise<{ account: ConnectedAccount; loginId: string }> {
    const account = (await this.accountsReadBy(userId)).find(entry => entry.bridge.name === bridge && entry.accountName === accountName);
    if (!account) throw new ElementChatRefusal("You don't have access to this number", 403);
    const loginId = await this.connectedLoginId(account);
    if (!loginId) throw new ElementChatRefusal(`${account.displayName} is not connected`);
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

/** A refusal of our bridge build (400, 403, 502 or 504, with a message for people) as the relay bot's. */
function bridgeRefusal(error: Error): never {
  if (!(error instanceof BridgeLoginError)) throw error;
  throw new ElementChatRefusal(error.message, [400, 403, 502, 504].includes(error.status) ? error.status : 502);
}

/**
 * WhatsApp has no channels on some numbers (2026-10-22: a +7 number), and the
 * bridge answers every refusal with "Internal error creating group", so the
 * text cannot say more than that.
 */
export function channelRefusal(inbox: string): string {
  return `WhatsApp did not create the channel on ${inbox}. Some numbers can't have channels: create it on the phone, then post to it from CIRQLE.`;
}

/** WhatsApp's codes for a participant it would not add (whatsmeow's participant change errors). */
const participantRefusals: Record<string, Pick<AddMemberOutcome, "error" | "message">> = {
  "401": { error: "not_admin", message: "The number is not an admin of this group." },
  "403": { error: "privacy", message: "Their privacy settings don't let others add them to groups. Send them an invite link from the phone." },
  "408": { error: "recently_left", message: "They left this group recently, so WhatsApp won't add them back yet." },
  "409": { error: "already_member", message: "They are already in this group." },
};

/** How adding `contact` ended, from the bridge's answer to the owner's invite (undefined: no answer in time). */
export function addMemberOutcome(contact: string, member: string, answer: BridgeAnswer | undefined): AddMemberOutcome {
  if (!answer) return { outcome: "unknown", contact, member, message: "No answer yet. Check the member list in a minute." };
  if (answer.ok) return { outcome: "added", contact, member };
  const code = answer.internalError?.match(/code (\d+)/)?.[1];
  const known = code ? participantRefusals[code] : undefined;
  if (known) return { outcome: "failed", contact, member, ...known };
  return { outcome: "failed", contact, member, error: "failed", message: answer.message ?? answer.internalError ?? "The number could not add them." };
}

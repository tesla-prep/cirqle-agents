import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import type { BridgeCommandRooms } from "./bridge-command-rooms.js";
import { anotherInboxRelays, relayLoginFor } from "./account-logins.js";
import { listsNumberUsers, numberUsers, numberUsersEventType } from "./account-number-users.js";
import {
  bridgedRoomKind,
  portalReceiver,
  privateChatContact,
  receivesChat,
  staffToRaiseForRemoval,
  type RoomStateEvent,
} from "./bridged-room-kind.js";
import type { ConnectedAccountRegistry } from "./connected-account-registry.js";
import { contactLids, contactPhonesEventType, contactPhonesUpdates } from "./contact-phones.js";
import { inboxIdOf, type InboxId, type InboxReaderRegistry } from "./inbox-readers.js";
import { learningCenterReaderId } from "./learning-center-appservice.js";
import type { MatrixAppserviceClient } from "./matrix-client.js";
import { respondIoReaderId, type RespondIoInboxRegistry } from "./respond-io-inboxes.js";
import {
  accountSpaceName,
  bridgeFor,
  parseAccountOwnerId,
  type BridgeName,
  type ConnectedAccount,
  type MatrixRoomId,
  type MatrixUserId,
} from "./matrix-ids.js";
import { directChatsWith, type PrivateChat } from "./staff-direct-chats.js";
import { chatReaders, planStaffMembership } from "./staff-membership.js";
import type { TeamStaffRegistry } from "./team-staff-registry.js";
import type { BridgeLogin, BridgeProvisioningClient } from "./account-connection/bridge-provisioning-client.js";
import { retireNewChatRoom } from "./retired-new-chat-rooms.js";

/** Owner's room account data: which bridge login staff messages are relayed through. */
const relayMarker = "com.cirqle.team_messenger.relay";
/** State in each account space: whether its number is connected (inboxState). */
const inboxStateEventType = "com.cirqle.team_messenger.inbox";
const inboxStateSchema = z.object({
  connected: z.boolean(), number: z.string(), state: z.string(),
  error: z.string().optional(), restricted_until: z.string().optional(), enforcement_type: z.string().optional(),
  hold_reason: z.string().optional(), on_connect: z.boolean().optional(),
});

/**
 * What CIRQLE Messenger shows about an account's number, from the bridge's
 * login: `connected` stays true through short drops (the phone offline for a
 * while) and turns false once WhatsApp or Telegram ended the session.
 */
export function inboxState(login: BridgeLogin, holdReason?: string) {
  const state = login.state ?? "UNKNOWN";
  const active = login.restrictedUntil && login.restrictedUntil.getTime() > Date.now();
  return {
    connected: !login.loggedOut && state !== "LOGGED_OUT",
    number: login.name,
    state,
    ...(login.error && { error: login.error }),
    ...(active && login.restrictedUntil && { restricted_until: login.restrictedUntil.toISOString() }),
    ...(active && login.enforcementType && { enforcement_type: login.enforcementType }),
    ...(holdReason && { hold_reason: holdReason }),
    ...(login.onConnect !== undefined && { on_connect: login.onConnect }),
  };
}
const relayMarkerSchema = z.object({ login: z.string() });

/**
 * Makes a bridged chat usable by the team:
 *
 *   bridge invites owner ──> owner joins ──> portal? relay bot (bridge admin) has the bridge
 *                                        │   "set-relay <login>" from its own command room
 *                                        └─> the account's readers who are staff, and Learning
 *                                            Center's reader, invited by owner, joined by server admin
 *                                        └─> every other local person removed by server admin
 *                                        └─> group the account administers? readers get the kick level
 *
 * The relay bot is the only bridge admin, so connecting a new account needs no
 * bridge config change, and nothing about relay shows up in the chat itself.
 * Readers are per account (inbox-readers.ts); a chat two accounts share is for
 * both accounts' readers, and a private chat is only for the account whose
 * login it was opened through (receivesChat). Spaces (one per account) get the same membership so
 * the account shows up in the sidebar. Read-only channels and the owner's
 * management room are left alone. A Telegram account's chat with Telegram
 * itself carries login codes, so everyone but the owner is removed from it.
 * The accounts' old «➕ Новый чат» rooms are retired (retired-new-chat-rooms.ts).
 * Private chats are listed under «People» for the readers in them (staff-direct-chats.ts).
 */
export class TeamRoomSetup {
  private readonly roomQueues = new Map<MatrixRoomId, Promise<void>>();
  /** Bridged chats staff write in, with the account owner set up in each (for reaction-mirror.ts). */
  private readonly portalOwners = new Map<MatrixRoomId, MatrixUserId>();

  constructor(
    private readonly client: MatrixAppserviceClient,
    private readonly team: { serverName: string },
    private readonly adminRoom: MatrixRoomId,
    private readonly registry: ConnectedAccountRegistry,
    private readonly staff: TeamStaffRegistry,
    private readonly readers: InboxReaderRegistry,
    private readonly provisioning: Record<BridgeName, BridgeProvisioningClient>,
    private readonly bridgeCommands: BridgeCommandRooms,
    /** Acts as staff, through Learning Center's appservice, to write their `m.direct`. */
    private readonly staffClient: MatrixAppserviceClient,
    /** The logins in a bridged group, when the bridge's database says (WhatsApp). */
    private readonly loginsInChat: (bridge: BridgeName, room: MatrixRoomId) => string[] | undefined,
    /** The login a bridged group is relayed through now, when the bridge's database says (WhatsApp). */
    private readonly portalRelay: (bridge: BridgeName, room: MatrixRoomId) => string | undefined,
    /** The WhatsApp inboxes switched to Respond.io in Directory (respond-io-inboxes.ts). */
    private readonly respondIo: RespondIoInboxRegistry,
    /** The LIDs WhatsApp gave a login's own number, when the bridge's database says (WhatsApp). */
    private readonly numberLids: (bridge: BridgeName, loginId: string) => string[],
    /** Every LID → number (E.164) WhatsApp has told the bridge; empty without its database. */
    private readonly lidPhones: () => ReadonlyMap<string, string>,
    private readonly holdReason: (id: string) => Promise<string | undefined>,
  ) {}

  /** The account an invite belongs to, when a bridge bot invites one of our owners. */
  accountForBridgeInvite(owner: MatrixUserId, inviter: MatrixUserId): ConnectedAccount | undefined {
    const parsed = parseAccountOwnerId(owner, this.team.serverName);
    if (!parsed) return undefined;
    const bridge = bridgeFor(parsed.bridge, this.team.serverName);
    if (bridge.botId !== inviter) return undefined;
    return { bridge, accountName: parsed.accountName, displayName: parsed.accountName, ownerId: owner };
  }

  async acceptBridgeInvite(account: ConnectedAccount, room: MatrixRoomId): Promise<void> {
    const readers = await this.readersByOwner();
    const respondIoInboxes = await this.respondIo.inboxes();
    const setUp = await this.inRoomQueue(room, async () => {
      await this.client.join(room, account.ownerId);
      return this.setUp(account, room, readers, respondIoInboxes);
    });
    if (setUp?.privateChat) await this.listUnderPeople([setUp.privateChat]);
  }

  async reconcile(): Promise<void> {
    const readers = await this.readersByOwner();
    const respondIoInboxes = await this.respondIo.inboxes();
    const privateChats: PrivateChatOfReaders[] = [];
    const phones = this.lidPhones();
    for (const account of await this.registry.list()) {
      const lids = new Set<string>();
      const invites = await this.client.pendingInvites(account.ownerId);
      for (const [room, inviter] of invites) {
        if (inviter === account.bridge.botId) await this.acceptBridgeInvite(account, room);
      }
      for (const room of await this.client.joinedRooms(account.ownerId)) {
        const setUp = await this.inRoomQueue(room, () => this.setUp(account, room, readers, respondIoInboxes)).catch(error =>
          console.error(`${room}: setup failed`, error instanceof Error ? error.message : error),
        );
        if (setUp?.privateChat) privateChats.push(setUp.privateChat);
        for (const lid of setUp?.lids ?? []) lids.add(lid);
      }
      await this.listContactPhones(account, lids, phones).catch(error =>
        console.error(`${account.ownerId}: listing contact numbers failed`, error instanceof Error ? error.message : error),
      );
      await this.retireNewChatRoom(account).catch(error =>
        console.error(`${account.ownerId}: retiring «➕ Новый чат» failed`, error instanceof Error ? error.message : error),
      );
      await this.nameOwner(account).catch(error =>
        console.error(`${account.ownerId}: naming the owner failed`, error instanceof Error ? error.message : error),
      );
    }
    await this.listUnderPeople(privateChats);
  }

  /** Adds bridged private chats to each reader's `m.direct`, so Element shows them under «People». */
  private async listUnderPeople(privateChats: readonly PrivateChatOfReaders[]): Promise<void> {
    const chatsByReader = new Map<MatrixUserId, PrivateChat[]>();
    for (const { readers, ...chat } of privateChats) {
      for (const userId of readers) chatsByReader.set(userId, [...(chatsByReader.get(userId) ?? []), chat]);
    }
    for (const [userId, chats] of chatsByReader) {
      try {
        const direct = directChatsWith(await this.staffClient.userAccountData(userId, "m.direct"), chats);
        if (!direct) continue;
        await this.staffClient.setUserAccountData(userId, "m.direct", direct);
        console.log(`${userId}: private chats listed under People`);
      } catch (error) {
        console.error(`${userId}: listing private chats failed`, error instanceof Error ? error.message : error);
      }
    }
  }

  /**
   * The owner is who the number is in Matrix: a mention of our own number in a
   * group, a reaction repeated as the number, a member list. It carries the
   * inbox's name from Directory instead of "account_whatsapp_wa-… 💕".
   */
  private async nameOwner(account: ConnectedAccount): Promise<void> {
    if ((await this.client.displayName(account.ownerId)) === account.displayName) return;
    await this.client.setDisplayName(account.ownerId, account.displayName);
    console.log(`${account.ownerId}: named "${account.displayName}"`);
  }

  private async retireNewChatRoom(account: ConnectedAccount): Promise<void> {
    const spaces = (await this.provisioning[account.bridge.name].logins(account.ownerId)).map(login => login.spaceRoom);
    await retireNewChatRoom(this.client, account, spaces, this.adminRoom, this.team.serverName);
  }

  /**
   * Makes sure a newly granted person has a Matrix account, so their chats are
   * ready before the first sign-in; SSO then signs them in to that account.
   * The server answers in the admin room, including "already exists".
   */
  async createStaffAccount(userId: MatrixUserId): Promise<void> {
    await this.client.sendText(this.adminRoom, `!admin users create-user ${userId.slice(1, userId.indexOf(":"))}`);
  }

  /** Each account owner's readers who are staff: the people its chats are for. */
  private async readersByOwner(): Promise<Map<MatrixUserId, Set<MatrixUserId>>> {
    const accounts = await this.registry.list();
    const staff = new Set(await this.staff.list());
    const readers = await this.readers.readers(accounts.map(account => inboxIdOf(account.bridge.name, account.accountName)));
    return new Map(
      accounts.map(account => [
        account.ownerId,
        new Set((readers.get(inboxIdOf(account.bridge.name, account.accountName)) ?? []).filter(userId => staff.has(userId))),
      ]),
    );
  }

  private async setUp(
    account: ConnectedAccount,
    room: MatrixRoomId,
    readersByOwner: ReadonlyMap<MatrixUserId, ReadonlySet<MatrixUserId>>,
    respondIoInboxes: ReadonlySet<InboxId>,
  ): Promise<{ privateChat?: PrivateChatOfReaders; lids: string[] } | undefined> {
    const state = await this.client.roomState(room, account.ownerId);
    const kind = bridgedRoomKind(state, account.ownerId);
    if (kind === "other" || kind === "read-only-portal") return undefined;
    if (kind === "portal") {
      const logins = await this.provisioning[account.bridge.name].logins(account.ownerId);
      if (!receivesChat(state, logins)) return undefined;
      await this.ensureRelay(account, room, state, logins);
      this.portalOwners.set(room, account.ownerId);
    }
    // Learning Center's reader is in every chat a reader can see, so GBrain indexes it.
    const people =
      kind === "telegram-service-chat"
        ? new Set<MatrixUserId>()
        : new Set([...chatReaders(state, account.ownerId, readersByOwner), learningCenterReaderId(this.team.serverName)]);
    const contact = kind === "portal" ? privateChatContact(state) : undefined;
    // Private chats of the inboxes switched to Respond.io also get the adapter's user (respond-io-inboxes.ts).
    const respondIo = respondIoReaderId(this.team.serverName);
    if (contact && respondIoInboxes.has(inboxIdOf(account.bridge.name, account.accountName))) people.add(respondIo);
    await this.applyMembership(room, account.ownerId, people);
    if (kind === "portal") await this.letStaffRemovePeople(room, account.ownerId, state, people);
    if (kind === "space") await this.setUpAccountSpace(account, room, state);
    const services = new Set([learningCenterReaderId(this.team.serverName), respondIo]);
    const lids = account.bridge.name === "whatsapp" && kind === "portal" ? contactLids(state, this.team.serverName) : [];
    if (!contact) return { lids };
    return { privateChat: { room, contact, readers: [...people].filter(userId => !services.has(userId)) }, lids };
  }

  /** Lists the numbers of the account's LID contacts in the spaces of its logins (contact-phones.ts). */
  private async listContactPhones(account: ConnectedAccount, lids: ReadonlySet<string>, phones: ReadonlyMap<string, string>): Promise<void> {
    if (account.bridge.name !== "whatsapp" || !phones.size) return;
    for (const login of await this.provisioning.whatsapp.logins(account.ownerId)) {
      if (!login.spaceRoom) continue;
      const updates = contactPhonesUpdates(await this.client.roomState(login.spaceRoom, account.ownerId), lids, phones);
      for (const update of updates) {
        await this.client.sendState(login.spaceRoom, contactPhonesEventType, update.stateKey, update.content, account.ownerId);
      }
      if (updates.length) console.log(`${login.spaceRoom}: numbers of ${[...lids].filter(lid => phones.has(lid)).length} contacts listed`);
    }
  }

  /** In a group the account administers, staff get the kick level, so «Удалить из чата» works in Element. */
  private async letStaffRemovePeople(
    room: MatrixRoomId,
    owner: MatrixUserId,
    state: RoomStateEvent[],
    staff: ReadonlySet<MatrixUserId>,
  ): Promise<void> {
    const reader = learningCenterReaderId(this.team.serverName);
    const raise = staffToRaiseForRemoval(state, owner, [...staff].filter(userId => userId !== reader));
    if (!raise) return;
    await this.client.setUserPowerLevels(room, Object.fromEntries(raise.staff.map(userId => [userId, raise.level])), owner);
    console.log(`${room}: staff can remove people: ${raise.staff.join(" ")}`);
  }

  /** Invites and force-joins `people`, and removes every other local person. */
  private async applyMembership(room: MatrixRoomId, owner: MatrixUserId, people: ReadonlySet<MatrixUserId>): Promise<void> {
    const plan = planStaffMembership(await this.client.members(room, owner), people, this.team.serverName);
    for (const userId of plan.invite) await this.client.invite(room, userId, owner);
    for (const userId of plan.forceJoin) {
      await this.client.sendText(this.adminRoom, `!admin users force-join-room ${userId} ${room}`);
    }
    for (const userId of plan.remove) {
      await this.client.sendText(this.adminRoom, `!admin users force-leave-room ${userId} ${room}`);
    }
    if (plan.forceJoin.length || plan.remove.length) {
      console.log(`${room}: joined ${plan.forceJoin.join(" ") || "-"}, removed ${plan.remove.join(" ") || "-"}`);
    }
  }

  /**
   * Staff messages in this chat go out through the account's login, without a name prefix.
   * Re-done when the account is reconnected under a different login, and in a
   * group when its relay login is logged out and another of the account's logins is in it.
   */
  private async ensureRelay(
    account: ConnectedAccount,
    room: MatrixRoomId,
    state: RoomStateEvent[],
    logins: readonly BridgeLogin[],
  ): Promise<void> {
    const marker = relayMarkerSchema.safeParse(await this.client.roomAccountData(room, relayMarker, account.ownerId));
    const currentRelay = marker.success ? marker.data.login : undefined;
    const chat = {
      receiver: portalReceiver(state),
      loginsInChat: this.loginsInChat(account.bridge.name, room),
      relay: this.portalRelay(account.bridge.name, room),
    };
    if (chat.relay && !chat.receiver && !logins.some(entry => entry.id === chat.relay)) {
      if (anotherInboxRelays(logins, chat, await this.connectedLoginsOfOtherInboxes(account))) return;
    }
    const login = relayLoginFor(logins, chat, currentRelay);
    if (!login || login.id === currentRelay) return;
    await this.bridgeCommands.runIn(account.bridge, room, `set-relay ${login.id}`);
    await this.client.setRoomAccountData(room, relayMarker, account.ownerId, { login: login.id });
    console.log(`relay set in ${room} through ${login.name} (${account.ownerId})`);
  }

  private async connectedLoginsOfOtherInboxes(account: ConnectedAccount): Promise<string[]> {
    const ids: string[] = [];
    for (const other of await this.registry.list()) {
      if (other.bridge.name !== account.bridge.name || other.ownerId === account.ownerId) continue;
      const logins = await this.provisioning[other.bridge.name].logins(other.ownerId);
      ids.push(...logins.filter(login => !login.loggedOut).map(login => login.id));
    }
    return ids;
  }

  /**
   * Only a space the bridge reports for one of the account's logins is the
   * account's, never a Telegram group's own space.
   */
  private async setUpAccountSpace(account: ConnectedAccount, room: MatrixRoomId, state: RoomStateEvent[]): Promise<void> {
    const logins = await this.provisioning[account.bridge.name].logins(account.ownerId);
    const login = logins.find(entry => entry.spaceRoom === room);
    if (!login) return;
    await this.nameAccountSpace(account, room, state, login.name, logins.length);
    await this.listNumberUsers(account, room, state, login.id);
    await this.publishInboxState(account, room, state, login);
  }

  /** Lets CIRQLE Messenger mark a number that is no longer connected (2026-10-24: «Main #1», no device since 10-22). */
  private async publishInboxState(account: ConnectedAccount, room: MatrixRoomId, state: RoomStateEvent[], login: BridgeLogin): Promise<void> {
    const hold = account.bridge.name === "whatsapp" && login.loggedOut ? await this.holdReason(login.id) : undefined;
    const next = inboxState(login, hold);
    const current = inboxStateSchema.safeParse(state.find(event => event.type === inboxStateEventType && event.state_key === "")?.content).data;
    if (isDeepStrictEqual(current, next)) return;
    await this.client.sendState(room, inboxStateEventType, "", { ...next }, account.ownerId);
    console.log(`${room}: inbox ${next.number} ${next.connected ? "connected" : "not connected"} (${next.state})`);
  }

  /**
   * The bridge names the account's space after the phone number or nick; staff
   * should see the name given in Directory instead. With several logins each
   * space also names its number.
   */
  private async nameAccountSpace(
    account: ConnectedAccount,
    room: MatrixRoomId,
    state: RoomStateEvent[],
    loginName: string,
    loginCount: number,
  ): Promise<void> {
    const registered = (await this.registry.list()).find(
      entry => entry.bridge.name === account.bridge.name && entry.accountName === account.accountName,
    );
    if (!registered) return;
    const name = accountSpaceName(account.bridge.name, registered.displayName) + (loginCount > 1 ? ` (${loginName})` : "");
    if (state.find(event => event.type === "m.room.name")?.content.name === name) return;
    await this.client.setRoomName(room, name, account.ownerId);
    console.log(`${room}: space named "${name}"`);
  }

  /** Lists the number's own bridge users in its space, so Element puts what the owner sends from the phone on our side. */
  private async listNumberUsers(
    account: ConnectedAccount,
    room: MatrixRoomId,
    state: RoomStateEvent[],
    loginId: string,
  ): Promise<void> {
    const users = numberUsers(account.bridge.name, loginId, this.numberLids(account.bridge.name, loginId), this.team.serverName);
    const listed = state.find(event => event.type === numberUsersEventType && event.state_key === "")?.content;
    if (listsNumberUsers(listed, users)) return;
    await this.client.sendState(room, numberUsersEventType, "", { user_ids: users }, account.ownerId);
    console.log(`${room}: number users ${users.join(" ")}`);
  }

  /** The account owner of a bridged chat staff write in; undefined for any other room. */
  portalOwner(room: MatrixRoomId): MatrixUserId | undefined {
    return this.portalOwners.get(room);
  }

  /** Transactions and periodic reconciliation may touch the same room at once. */
  private inRoomQueue<Outcome>(room: MatrixRoomId, work: () => Promise<Outcome>): Promise<Outcome> {
    const next = (this.roomQueues.get(room) ?? Promise.resolve()).then(work, work);
    this.roomQueues.set(room, next.then(() => undefined, () => undefined));
    return next;
  }
}

/** A private chat and the readers in it, who should see it under «People». */
interface PrivateChatOfReaders extends PrivateChat {
  readers: MatrixUserId[];
}

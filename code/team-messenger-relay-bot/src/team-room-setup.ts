import { z } from "zod";

import type { BridgeCommandRooms } from "./bridge-command-rooms.js";
import { bridgedRoomKind, staffToRaiseForRemoval, type RoomStateEvent } from "./bridged-room-kind.js";
import type { ConnectedAccountRegistry } from "./connected-account-registry.js";
import { inboxIdOf, type InboxReaderRegistry } from "./inbox-readers.js";
import { learningCenterReaderId } from "./learning-center-appservice.js";
import type { MatrixAppserviceClient } from "./matrix-client.js";
import {
  accountSpaceName,
  bridgeFor,
  parseAccountOwnerId,
  type BridgeName,
  type ConnectedAccount,
  type MatrixRoomId,
  type MatrixUserId,
} from "./matrix-ids.js";
import { chatReaders, planStaffMembership } from "./staff-membership.js";
import type { TeamStaffRegistry } from "./team-staff-registry.js";
import type { BridgeProvisioningClient } from "./account-connection/bridge-provisioning-client.js";
import type { NewChatRooms } from "./new-chat-room/new-chat-rooms.js";

/** Owner's room account data: which bridge login staff messages are relayed through. */
const relayMarker = "com.cirqle.team_messenger.relay";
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
 * both accounts' readers. Spaces (one per account) get the same membership so
 * the account shows up in the sidebar. Read-only channels and the owner's
 * management room are left alone. A Telegram account's chat with Telegram
 * itself carries login codes, so everyone but the owner is removed from it.
 * Each account also gets a «➕ Новый чат» room (new-chat-rooms.ts) with its readers.
 */
export class TeamRoomSetup {
  private readonly roomQueues = new Map<MatrixRoomId, Promise<void>>();

  constructor(
    private readonly client: MatrixAppserviceClient,
    private readonly team: { serverName: string },
    private readonly adminRoom: MatrixRoomId,
    private readonly registry: ConnectedAccountRegistry,
    private readonly staff: TeamStaffRegistry,
    private readonly readers: InboxReaderRegistry,
    private readonly provisioning: Record<BridgeName, BridgeProvisioningClient>,
    private readonly bridgeCommands: BridgeCommandRooms,
    private readonly newChatRooms: NewChatRooms,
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
    await this.inRoomQueue(room, async () => {
      await this.client.join(room, account.ownerId);
      await this.setUp(account, room, readers);
    });
  }

  async reconcile(): Promise<void> {
    const readers = await this.readersByOwner();
    for (const account of await this.registry.list()) {
      const invites = await this.client.pendingInvites(account.ownerId);
      for (const [room, inviter] of invites) {
        if (inviter === account.bridge.botId) await this.acceptBridgeInvite(account, room);
      }
      for (const room of await this.client.joinedRooms(account.ownerId)) {
        await this.inRoomQueue(room, () => this.setUp(account, room, readers)).catch(error =>
          console.error(`${room}: setup failed`, error instanceof Error ? error.message : error),
        );
      }
      await this.setUpNewChatRoom(account, readers.get(account.ownerId) ?? new Set()).catch(error =>
        console.error(`${account.ownerId}: new chat room setup failed`, error instanceof Error ? error.message : error),
      );
    }
  }

  /** The account's «➕ Новый чат» room, in its space, with exactly its readers (it is not indexed). */
  private async setUpNewChatRoom(account: ConnectedAccount, readers: ReadonlySet<MatrixUserId>): Promise<void> {
    const [login] = await this.provisioning[account.bridge.name].logins(account.ownerId);
    if (!login) return;
    const room = await this.newChatRooms.ensure(account, login.spaceRoom);
    await this.inRoomQueue(room, () => this.applyMembership(room, account.ownerId, readers));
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
  ): Promise<void> {
    const state = await this.client.roomState(room, account.ownerId);
    const kind = bridgedRoomKind(state, account.ownerId);
    if (kind === "other" || kind === "read-only-portal") return;
    if (kind === "portal") await this.ensureRelay(account, room);
    // Learning Center's reader is in every chat a reader can see, so GBrain indexes it.
    const people =
      kind === "telegram-service-chat"
        ? new Set<MatrixUserId>()
        : new Set([...chatReaders(state, account.ownerId, readersByOwner), learningCenterReaderId(this.team.serverName)]);
    await this.applyMembership(room, account.ownerId, people);
    if (kind === "portal") await this.letStaffRemovePeople(room, account.ownerId, state, people);
    if (kind === "space") await this.nameAccountSpace(account, room, state);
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
   * Re-done when the account is reconnected under a different login.
   */
  private async ensureRelay(account: ConnectedAccount, room: MatrixRoomId): Promise<void> {
    const [login] = await this.provisioning[account.bridge.name].logins(account.ownerId);
    if (!login) return;
    const marker = relayMarkerSchema.safeParse(await this.client.roomAccountData(room, relayMarker, account.ownerId));
    if (marker.success && marker.data.login === login.id) return;
    await this.bridgeCommands.runIn(account.bridge, room, `set-relay ${login.id}`);
    await this.client.setRoomAccountData(room, relayMarker, account.ownerId, { login: login.id });
    console.log(`relay set in ${room} through ${login.name} (${account.ownerId})`);
  }

  /**
   * The bridge names the account's space after the phone number or nick; staff
   * should see the name given in Directory instead. Only the space the bridge
   * reports for this login is renamed, never a Telegram group's own space.
   */
  private async nameAccountSpace(account: ConnectedAccount, room: MatrixRoomId, state: RoomStateEvent[]): Promise<void> {
    const [login] = await this.provisioning[account.bridge.name].logins(account.ownerId);
    if (login?.spaceRoom !== room) return;
    const registered = (await this.registry.list()).find(
      entry => entry.bridge.name === account.bridge.name && entry.accountName === account.accountName,
    );
    if (!registered) return;
    const name = accountSpaceName(account.bridge.name, registered.displayName);
    if (state.find(event => event.type === "m.room.name")?.content.name === name) return;
    await this.client.setRoomName(room, name, account.ownerId);
    console.log(`${room}: space named "${name}"`);
  }

  /** Transactions and periodic reconciliation may touch the same room at once. */
  private inRoomQueue(room: MatrixRoomId, work: () => Promise<void>): Promise<void> {
    const next = (this.roomQueues.get(room) ?? Promise.resolve()).then(work, work);
    this.roomQueues.set(room, next.catch(() => undefined));
    return next;
  }
}

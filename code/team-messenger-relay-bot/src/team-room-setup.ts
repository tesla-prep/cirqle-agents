import { bridgedRoomKind } from "./bridged-room-kind.js";
import type { RelayBotConfiguration } from "./config.js";
import type { MatrixAppserviceClient } from "./matrix-client.js";
import type { ConnectedAccount, MatrixRoomId, MatrixUserId } from "./matrix-ids.js";
import { planStaffMembership } from "./staff-membership.js";

const relayMarker = "com.cirqle.team_messenger.relay";

/**
 * Makes a bridged chat usable by the team:
 *
 *   bridge invites owner ──> owner joins ──> portal? owner sends "set-relay"
 *                                        └─> staff invited by owner, joined by admin
 *                                        └─> non-staff people removed by admin
 *
 * Spaces (one per connected account) get the same staff membership so the
 * account shows up in the staff member's sidebar. Read-only channels and the
 * owner's management room are left alone.
 */
export class TeamRoomSetup {
  private readonly roomQueues = new Map<MatrixRoomId, Promise<void>>();

  constructor(
    private readonly client: MatrixAppserviceClient,
    private readonly configuration: RelayBotConfiguration,
    private readonly adminRoom: MatrixRoomId,
  ) {}

  accountForBridgeInvite(owner: MatrixUserId, inviter: MatrixUserId): ConnectedAccount | undefined {
    return this.configuration.accounts.find(
      account => account.ownerId === owner && account.bridge.botId === inviter,
    );
  }

  acceptBridgeInvite(account: ConnectedAccount, room: MatrixRoomId): Promise<void> {
    return this.inRoomQueue(room, async () => {
      await this.client.join(room, account.ownerId);
      await this.setUp(account, room);
    });
  }

  async reconcile(): Promise<void> {
    for (const account of this.configuration.accounts) {
      const invites = await this.client.pendingInvites(account.ownerId);
      for (const [room, inviter] of invites) {
        if (inviter === account.bridge.botId) await this.acceptBridgeInvite(account, room);
      }
      for (const room of await this.client.joinedRooms(account.ownerId)) {
        await this.inRoomQueue(room, () => this.setUp(account, room)).catch(error =>
          console.error(`${room}: setup failed`, error instanceof Error ? error.message : error),
        );
      }
    }
  }

  private async setUp(account: ConnectedAccount, room: MatrixRoomId): Promise<void> {
    const kind = bridgedRoomKind(await this.client.roomState(room, account.ownerId), account.ownerId);
    if (kind === "other" || kind === "read-only-portal") return;
    if (kind === "portal" && !(await this.client.hasRoomMarker(room, relayMarker, account.ownerId))) {
      await this.client.sendText(room, `${account.bridge.commandPrefix} set-relay`, account.ownerId);
      await this.client.setRoomMarker(room, relayMarker, account.ownerId);
      console.log(`relay set in ${room} for ${account.ownerId}`);
    }
    const plan = planStaffMembership(
      await this.client.members(room, account.ownerId),
      this.configuration.staff,
      this.configuration.serverName,
    );
    for (const userId of plan.invite) await this.client.invite(room, userId, account.ownerId);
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

  /** Transactions and periodic reconciliation may touch the same room at once. */
  private inRoomQueue(room: MatrixRoomId, work: () => Promise<void>): Promise<void> {
    const next = (this.roomQueues.get(room) ?? Promise.resolve()).then(work, work);
    this.roomQueues.set(room, next.catch(() => undefined));
    return next;
  }
}

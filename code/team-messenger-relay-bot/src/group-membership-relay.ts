import { setTimeout as sleep } from "node:timers/promises";

import type { ConnectedAccountRegistry } from "./connected-account-registry.js";
import type { MatrixAppserviceClient } from "./matrix-client.js";
import type { BridgeName, MatrixRoomId, MatrixUserId } from "./matrix-ids.js";
import { isServiceUser } from "./staff-membership.js";

/** A staff member invited or removed a WhatsApp or Telegram person in a bridged chat. */
export interface GhostMembershipChange {
  room: MatrixRoomId;
  ghost: MatrixUserId;
  bridge: BridgeName;
  change: "add" | "remove";
}

/**
 * Reads a membership event: an invite of a bridge ghost, or its removal by
 * someone else, sent by a local staff member. The owner's own repeats and the
 * bridge's reverts come from service users and are ignored.
 */
export function ghostMembershipChange(
  event: { type: string; room_id: string; sender: string; state_key?: string | undefined; content: { membership?: string | undefined } },
  serverName: string,
): GhostMembershipChange | undefined {
  const ghost = event.state_key ?? "";
  const bridge = ghost.match(/^@(whatsapp|telegram)_/)?.[1] as BridgeName | undefined;
  if (event.type !== "m.room.member" || !bridge) return undefined;
  const sender = event.sender as MatrixUserId;
  if (!sender.endsWith(`:${serverName}`) || isServiceUser(sender) || sender === ghost) return undefined;
  const membership = event.content.membership;
  if (membership === "invite") return { room: event.room_id as MatrixRoomId, ghost: ghost as MatrixUserId, bridge, change: "add" };
  if (membership === "leave" || membership === "ban") {
    return { room: event.room_id as MatrixRoomId, ghost: ghost as MatrixUserId, bridge, change: "remove" };
  }
  return undefined;
}

/**
 * Staff add and remove people in a WhatsApp or Telegram group with Element's
 * own «Пригласить» and «Удалить из чата». The bridge only takes membership
 * changes from the account itself, so it reverts a staff member's change; the
 * account owner then makes the same change and the bridge carries it out:
 *
 *   staff invites ghost ──> bridge: relay not allowed, revert ──> owner invites ghost ──> added in the group
 *   staff removes ghost ──> bridge: revert (ghost back)        ──> owner removes ghost ──> removed from the group
 */
export class GroupMembershipRelay {
  constructor(
    private readonly client: MatrixAppserviceClient,
    private readonly registry: ConnectedAccountRegistry,
  ) {}

  async repeatAsOwner(change: GhostMembershipChange): Promise<void> {
    const owner = await this.ownerIn(change.room, change.bridge);
    if (!owner) return;
    const reverted = change.change === "add" ? (state?: string) => state !== "invite" : (state?: string) => state === "join";
    for (let attempt = 0; attempt < 20; attempt++) {
      const members = await this.client.members(change.room, owner);
      if (reverted(members.find(member => member.userId === change.ghost)?.membership)) {
        if (change.change === "add") await this.client.invite(change.room, change.ghost, owner);
        else await this.client.kick(change.room, change.ghost, owner);
        console.log(`${change.room}: ${change.change === "add" ? "invited" : "removed"} ${change.ghost} as ${owner}`);
        return;
      }
      await sleep(1_000);
    }
    console.error(`${change.room}: the bridge did not revert the staff change for ${change.ghost}; left as is`);
  }

  /** The owner of the account the chat belongs to: the one of that bridge who is in the room. */
  private async ownerIn(room: MatrixRoomId, bridge: BridgeName): Promise<MatrixUserId | undefined> {
    for (const account of await this.registry.list()) {
      if (account.bridge.name !== bridge) continue;
      const rooms = await this.client.joinedRooms(account.ownerId);
      if (rooms.includes(room)) return account.ownerId;
    }
    return undefined;
  }
}

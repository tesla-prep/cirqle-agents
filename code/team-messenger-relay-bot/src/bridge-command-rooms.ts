import { setTimeout as sleep } from "node:timers/promises";

import { z } from "zod";

import type { MatrixAppserviceClient } from "./matrix-client.js";
import type { Bridge, BridgeName, MatrixRoomId, MatrixUserId } from "./matrix-ids.js";

/** Relay bot's account data, one type per bridge and purpose: the room it gives that bridge commands in. */
const commandRoomType = (bridge: BridgeName, purpose: string | undefined) =>
  `com.cirqle.team_messenger.bridge_command_room.${bridge}${purpose ? `.${purpose}` : ""}`;
const commandRoomSchema = z.object({ roomId: z.string() });

/**
 * One private room per bridge where the relay bot gives the bridge bot
 * commands, so neither the command nor the bridge's reply lands in a chat
 * staff read:
 *
 *   relay bot ── "!wa doin <chat> set-relay <login>" ──> its WhatsApp command room
 *                       bridge bot runs it for <chat> and replies here <──┘
 *
 * The relay bot is a bridge admin, so `doin` works without it being in <chat>.
 * A `purpose` gives the commands whose answers the relay bot reads a room of
 * their own (invite-links.ts).
 */
export class BridgeCommandRooms {
  private readonly rooms = new Map<BridgeName, Promise<MatrixRoomId>>();

  constructor(
    private readonly client: MatrixAppserviceClient,
    private readonly team: { relayBotId: MatrixUserId },
    private readonly purpose?: string,
  ) {}

  async runIn(bridge: Bridge, chat: MatrixRoomId, command: string): Promise<void> {
    await this.client.sendText(await this.commandRoom(bridge), `${bridge.commandPrefix} doin ${chat} ${command}`);
  }

  commandRoom(bridge: Bridge): Promise<MatrixRoomId> {
    return this.rooms.get(bridge.name) ?? this.open(bridge, false);
  }

  /** A new command room in place of the current one, whose late answers are then never read. */
  replaceCommandRoom(bridge: Bridge): Promise<MatrixRoomId> {
    return this.open(bridge, true);
  }

  private open(bridge: Bridge, fresh: boolean): Promise<MatrixRoomId> {
    const room = this.openCommandRoom(bridge, fresh);
    room.catch(() => this.rooms.delete(bridge.name));
    this.rooms.set(bridge.name, room);
    return room;
  }

  private async openCommandRoom(bridge: Bridge, fresh: boolean): Promise<MatrixRoomId> {
    const type = commandRoomType(bridge.name, this.purpose);
    const known = fresh ? undefined : commandRoomSchema.safeParse(await this.client.ownAccountData(type)).data;
    let room = known?.roomId as MatrixRoomId | undefined;
    if (!room) {
      room = await this.client.createPrivateRoom(`${bridge.name} bridge commands${this.purpose ? ` (${this.purpose})` : ""}`);
      await this.client.setOwnAccountData(type, { roomId: room });
    }
    // The bridge bot joins on its own when invited; a command sent before that never reaches the bridge.
    for (let attempt = 0; attempt < 30; attempt++) {
      const members = await this.client.members(room, this.team.relayBotId);
      const membership = members.find(member => member.userId === bridge.botId)?.membership;
      if (membership === "join") return room;
      if (membership !== "invite") await this.client.invite(room, bridge.botId, this.team.relayBotId);
      await sleep(1_000);
    }
    throw new Error(`${bridge.botId} has not joined ${room}`);
  }
}

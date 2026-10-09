import { setTimeout as sleep } from "node:timers/promises";

import type { MatrixAppserviceClient } from "./matrix-client.js";
import type { Bridge, BridgeName, MatrixRoomId, MatrixUserId } from "./matrix-ids.js";

/**
 * One private room per bridge where the relay bot gives the bridge bot
 * commands, so neither the command nor the bridge's reply lands in a chat
 * staff read:
 *
 *   relay bot ── "!wa doin <chat> set-relay <login>" ──> #relay-bot-whatsapp:<server>
 *                       bridge bot runs it for <chat> and replies here <──┘
 *
 * The relay bot is a bridge admin, so `doin` works without it being in <chat>.
 */
export class BridgeCommandRooms {
  private readonly rooms = new Map<BridgeName, Promise<MatrixRoomId>>();

  constructor(
    private readonly client: MatrixAppserviceClient,
    private readonly team: { serverName: string; relayBotId: MatrixUserId },
  ) {}

  async runIn(bridge: Bridge, chat: MatrixRoomId, command: string): Promise<void> {
    await this.client.sendText(await this.commandRoom(bridge), `${bridge.commandPrefix} doin ${chat} ${command}`);
  }

  private commandRoom(bridge: Bridge): Promise<MatrixRoomId> {
    let room = this.rooms.get(bridge.name);
    if (!room) {
      room = this.openCommandRoom(bridge);
      room.catch(() => this.rooms.delete(bridge.name));
      this.rooms.set(bridge.name, room);
    }
    return room;
  }

  private async openCommandRoom(bridge: Bridge): Promise<MatrixRoomId> {
    const aliasLocalpart = `relay-bot-${bridge.name}`;
    const room =
      (await this.client.findRoomByAlias(`#${aliasLocalpart}:${this.team.serverName}`)) ??
      (await this.client.createPrivateRoom(aliasLocalpart));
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

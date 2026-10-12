import { z } from "zod";

import type { MatrixAppserviceClient } from "../matrix-client.js";
import type { BridgeName, ConnectedAccount, MatrixRoomId } from "../matrix-ids.js";
import { BridgeLoginError, type BridgeProvisioningClient } from "../account-connection/bridge-provisioning-client.js";
import { newChatHelp, parseNewChatCommand } from "./new-chat-commands.js";

/** Owner's account data: its «➕ Новый чат» room. */
const newChatRoomType = "com.cirqle.team_messenger.new_chat_room";
const newChatRoomSchema = z.object({ roomId: z.string() });

const networkNames: Record<BridgeName, string> = { whatsapp: "WhatsApp", telegram: "Telegram" };

/**
 * Staff can only answer chats an account already has, since they write through
 * relay. Each account therefore gets a room «➕ Новый чат» in its space where
 * staff ask for a chat, and the account itself opens it through the bridge:
 *
 *   staff: "+14695551234" ──> bridge create_dm as the owner ──> portal ──> staff joined ──> link back
 *   staff: "группа Name: +1…, @anna" ──> resolve each person ──> bridge create_group ──> link back
 *
 * Replies are notices from the owner, so nothing here ever reaches WhatsApp or Telegram.
 */
export class NewChatRooms {
  private readonly accountsByRoom = new Map<MatrixRoomId, ConnectedAccount>();

  constructor(
    private readonly client: MatrixAppserviceClient,
    private readonly serverName: string,
    private readonly provisioning: Record<BridgeName, BridgeProvisioningClient>,
    /** Joins the owner to a chat the bridge just opened and gives it relay and staff. */
    private readonly prepareChat: (account: ConnectedAccount, room: MatrixRoomId) => Promise<void>,
  ) {}

  /** The account's room, created on first use and kept in the account's space. */
  async ensure(account: ConnectedAccount, space: MatrixRoomId | undefined): Promise<MatrixRoomId> {
    const stored = newChatRoomSchema.safeParse(await this.client.userAccountData(account.ownerId, newChatRoomType));
    let room = stored.success ? (stored.data.roomId as MatrixRoomId) : undefined;
    if (!room) {
      const help = newChatHelp(account.bridge.name);
      room = await this.client.createRoomAs(account.ownerId, { name: "➕ Новый чат", topic: help, invite: [] });
      await this.client.setUserAccountData(account.ownerId, newChatRoomType, { roomId: room });
      await this.client.sendNotice(room, help, account.ownerId);
      console.log(`${account.ownerId}: new chat room ${room}`);
    }
    this.accountsByRoom.set(room, account);
    if (space) {
      const spaceState = await this.client.roomState(space, account.ownerId);
      if (!spaceState.some(event => event.type === "m.space.child" && event.state_key === room)) {
        await this.client.sendState(space, "m.space.child", room, { via: [this.serverName], suggested: true }, account.ownerId);
      }
    }
    return room;
  }

  isNewChatRoom(room: MatrixRoomId): boolean {
    return this.accountsByRoom.has(room);
  }

  /** A staff member's message in an account's room: open the chat or group it names, or explain. */
  async handle(room: MatrixRoomId, text: string): Promise<void> {
    const account = this.accountsByRoom.get(room);
    if (!account) return;
    const reply = (message: string) => this.client.sendNotice(room, message, account.ownerId);
    const network = networkNames[account.bridge.name];
    const provisioning = this.provisioning[account.bridge.name];
    const command = parseNewChatCommand(text, account.bridge.name);
    try {
      if (command.kind === "help") {
        await reply([command.problem, newChatHelp(account.bridge.name)].filter(Boolean).join("\n\n"));
      } else if (command.kind === "chat") {
        const person = await provisioning.resolvePerson(account.ownerId, command.person, true);
        if (!person?.dm_room_mxid) {
          await reply(`${command.person} не найден в ${network}.`);
          return;
        }
        await this.prepareChat(account, person.dm_room_mxid as MatrixRoomId);
        await reply(`Чат с ${person.name || command.person}: ${roomLink(person.dm_room_mxid)}`);
      } else {
        const found = await Promise.all(command.people.map(person => provisioning.resolvePerson(account.ownerId, person, false)));
        const missing = command.people.filter((_, index) => !found[index]);
        if (missing.length) {
          await reply(`Не найдены в ${network}: ${missing.join(", ")}. Группа не создана.`);
          return;
        }
        const group = await provisioning.createGroup(account.ownerId, {
          name: command.name,
          participants: found.map(person => person!.mxid ?? person!.id),
        });
        await this.prepareChat(account, group.mxid as MatrixRoomId);
        const failed = Object.keys(group.failed_participants ?? {});
        await reply(
          `Группа «${command.name}»: ${roomLink(group.mxid)}` +
            (failed.length ? `\nНе удалось добавить: ${failed.join(", ")}. Их можно пригласить из группы.` : ""),
        );
      }
    } catch (error) {
      const reason = error instanceof BridgeLoginError ? error.message : "внутренняя ошибка";
      console.error(`${room}: new chat failed`, error instanceof Error ? error.message : error);
      await reply(`Не получилось: ${reason}`).catch(() => undefined);
    }
  }
}

function roomLink(room: string): string {
  return `https://matrix.to/#/${room}`;
}


import { z } from "zod";

import type { MatrixAppserviceClient } from "../matrix-client.js";
import type { BridgeName, ConnectedAccount, MatrixRoomId } from "../matrix-ids.js";
import { primaryLogin } from "../account-logins.js";
import { BridgeLoginError, type BridgeProvisioningClient } from "../account-connection/bridge-provisioning-client.js";
import { newChatHelp, newChatTopic, parseNewChatCommand } from "./new-chat-commands.js";
import { channelNameMaxLength, parseNewChannelCommand } from "./new-channel.js";
import { newChatWidget, newChatWidgetId, widgetEventType, widgetLayoutEventType } from "./new-chat-widget.js";

/** Owner's account data: its «➕ Новый чат» room and which instructions are pinned there. */
const newChatRoomType = "com.cirqle.team_messenger.new_chat_room";
const newChatRoomSchema = z.object({ roomId: z.string(), instructions: z.number().optional() });
/** Raise when newChatTopic or newChatHelp changes, so existing rooms get the new text. */
const instructionsVersion = 3;
const widgetUrlSchema = z.object({ url: z.string() });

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
 * In Element on computers a form pinned above the room writes the same text (new-chat-widget.ts).
 */
export class NewChatRooms {
  private readonly accountsByRoom = new Map<MatrixRoomId, ConnectedAccount>();

  constructor(
    private readonly client: MatrixAppserviceClient,
    private readonly serverName: string,
    /** Where the relay bot serves the form, e.g. https://connect.example.com. */
    private readonly publicUrl: string,
    private readonly provisioning: Record<BridgeName, BridgeProvisioningClient>,
    /** Joins the owner to a chat the bridge just opened and gives it relay and staff. */
    private readonly prepareChat: (account: ConnectedAccount, room: MatrixRoomId) => Promise<void>,
  ) {}

  /** The account's room, created on first use and kept in the account's space. */
  async ensure(account: ConnectedAccount, space: MatrixRoomId | undefined): Promise<MatrixRoomId> {
    const stored = newChatRoomSchema.safeParse(await this.client.userAccountData(account.ownerId, newChatRoomType));
    let room = stored.success ? (stored.data.roomId as MatrixRoomId) : undefined;
    if (!room) {
      room = await this.client.createRoomAs(account.ownerId, { name: "➕ Новый чат", topic: newChatTopic, invite: [] });
      await this.client.setUserAccountData(account.ownerId, newChatRoomType, { roomId: room });
      console.log(`${account.ownerId}: new chat room ${room}`);
    }
    if (stored.data?.instructions !== instructionsVersion) {
      await this.pinInstructions(account, room);
      await this.client.setUserAccountData(account.ownerId, newChatRoomType, { roomId: room, instructions: instructionsVersion });
    }
    this.accountsByRoom.set(room, account);
    if (space) {
      const spaceState = await this.client.roomState(space, account.ownerId);
      if (!spaceState.some(event => event.type === "m.space.child" && event.state_key === room)) {
        await this.client.sendState(space, "m.space.child", room, { via: [this.serverName], suggested: true }, account.ownerId);
      }
    }
    await this.pinForm(account, room);
    return room;
  }

  /** Sets the topic and pins the instructions, which Element X shows at the top of the room. */
  private async pinInstructions(account: ConnectedAccount, room: MatrixRoomId): Promise<void> {
    await this.client.sendState(room, "m.room.topic", "", { topic: newChatTopic }, account.ownerId);
    const instructions = await this.client.sendNotice(room, newChatHelp(account.bridge.name), account.ownerId);
    await this.client.sendState(room, "m.room.pinned_events", "", { pinned: [instructions] }, account.ownerId);
    console.log(`${room}: instructions pinned`);
  }

  /**
   * Adds the form and pins it above the timeline. Element asks each person to
   * trust a widget event once, so the event is only rewritten when its URL changes.
   */
  private async pinForm(account: ConnectedAccount, room: MatrixRoomId): Promise<void> {
    const { widget, layout } = newChatWidget(this.publicUrl, account.bridge.name, account.ownerId);
    const current = widgetUrlSchema.safeParse(await this.client.stateEvent(room, widgetEventType, newChatWidgetId, account.ownerId));
    if (current.data?.url !== widget.url) {
      await this.client.sendState(room, widgetEventType, newChatWidgetId, widget, account.ownerId);
    }
    if (!(await this.client.stateEvent(room, widgetLayoutEventType, "", account.ownerId))) {
      await this.client.sendState(room, widgetLayoutEventType, "", layout, account.ownerId);
    }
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
    const channel = parseNewChannelCommand(text, account.bridge.name);
    try {
      if (channel) {
        if (channel.name.length > channelNameMaxLength) {
          await reply(`Название канала длиннее ${channelNameMaxLength} символов.`);
          return;
        }
        const loginId = primaryLogin(await provisioning.logins(account.ownerId))?.id;
        const created = await provisioning.createChannel(account.ownerId, channel.name, loginId);
        await this.prepareChat(account, created.mxid as MatrixRoomId);
        await reply(`Канал «${channel.name}»: ${roomLink(created.mxid)}`);
        return;
      }
      if (command.kind === "help") {
        await reply([command.problem, newChatHelp(account.bridge.name)].filter(Boolean).join("\n\n"));
        return;
      }
      // With two numbers in one account, new chats go through the connected one.
      const loginId = primaryLogin(await provisioning.logins(account.ownerId))?.id;
      if (command.kind === "chat") {
        const person = await provisioning.resolvePerson(account.ownerId, command.person, true, loginId);
        if (!person?.dm_room_mxid) {
          await reply(`${command.person} не найден в ${network}.`);
          return;
        }
        await this.prepareChat(account, person.dm_room_mxid as MatrixRoomId);
        await reply(`Чат с ${person.name || command.person}: ${roomLink(person.dm_room_mxid)}`);
      } else {
        const found = await Promise.all(
          command.people.map(person => provisioning.resolvePerson(account.ownerId, person, false, loginId)),
        );
        const missing = command.people.filter((_, index) => !found[index]);
        if (missing.length) {
          await reply(`Не найдены в ${network}: ${missing.join(", ")}. Группа не создана.`);
          return;
        }
        const group = await provisioning.createGroup(
          account.ownerId,
          { name: command.name, participants: found.map(person => person!.mxid ?? person!.id) },
          loginId,
        );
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


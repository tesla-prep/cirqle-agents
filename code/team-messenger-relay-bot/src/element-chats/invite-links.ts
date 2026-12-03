import { setTimeout as sleep } from "node:timers/promises";

import type { AppserviceEvent } from "../appservice-transaction.js";
import type { BridgeCommandRooms } from "../bridge-command-rooms.js";
import type { MatrixAppserviceClient } from "../matrix-client.js";
import type { ConnectedAccount, MatrixRoomId, MatrixUserId } from "../matrix-ids.js";
import { bridgeAnswer, type AppserviceEventWaiter } from "./bridge-answers.js";
import { ElementChatRefusal } from "./element-chats.js";
import { isWhatsAppAdmin, isWhatsAppGroup, type WhatsAppNumbersInRoom } from "./whatsapp-group-numbers.js";

/** Longer than whatsmeow waits for WhatsApp (75 s), so the bridge answers first, with the link or the timeout. */
const answerMs = 90_000;
/** How long the next command waits for the bridge to finish one we stopped waiting for. */
const bridgeBusyMs = 10 * 60_000;
const linkPrefix = "https://chat.whatsapp.com/";

/** The bridge's status for a command, or undefined when it never came. */
type BridgeDone = AppserviceEvent | undefined;

/**
 * «Invite to group via link» (VLA-1722) through the bridge's own `invite-link`
 * command, run as one of our numbers in a command room of its own, so neither
 * the command nor the link shows in the chat:
 *
 *   relay bot ── "!wa sudo <owner> doin <chat> invite-link [--reset]" ──> its invite-links command room
 *        bridge bot ── m.notice with the link or why not
 *                  └── com.beeper.message_send_status for the command's event
 *
 * The notice does not point at the command; the status after it does. So the
 * answer is the bot's last notice before the status of our command: a greeting,
 * or the answer to a command sent before a restart, ends before another status
 * or is not a notice. The bridge runs each command on its own, so the next
 * command goes only after the last one's status, even when the person stopped
 * waiting for it: two answers never interleave.
 */
export class WhatsAppInviteLinks {
  private queue: Promise<BridgeDone> = Promise.resolve(undefined);

  constructor(
    private readonly client: MatrixAppserviceClient,
    private readonly commandRooms: BridgeCommandRooms,
    private readonly events: AppserviceEventWaiter,
    private readonly relayBotId: MatrixUserId,
    private readonly waitMs = answerMs,
    private readonly busyMs = bridgeBusyMs,
  ) {}

  /**
   * The link of a group or community (its space room), from a connected number
   * of ours in it that the person reads, an admin when there is one. WhatsApp
   * gives admins the link, and members too in groups that let members add
   * people. `reset` revokes the link and makes a new one, which only an admin may.
   */
  async link(userId: MatrixUserId, room: MatrixRoomId, numbers: WhatsAppNumbersInRoom, connected: ConnectedAccount[], reset: boolean): Promise<string> {
    if (!numbers.inRoom.length) throw new ElementChatRefusal("None of your WhatsApp numbers is in this chat", 403);
    if (!isWhatsAppGroup(numbers.state)) throw new ElementChatRefusal("Only WhatsApp groups and communities have invite links");
    if (!connected.length) throw new ElementChatRefusal("Your numbers in this group are not connected to WhatsApp", 403);
    const admin = connected.find(account => isWhatsAppAdmin(numbers.state, account.ownerId));
    if (reset && !admin) throw new ElementChatRefusal("Only a group admin can reset the link, and none of your numbers here is one", 403);
    const acting = admin ?? connected[0]!;
    let bridgeDone: Promise<BridgeDone> = Promise.resolve(undefined);
    const link = this.queue.then(() => this.ask(acting, room, reset, done => (bridgeDone = done)));
    this.queue = link.then(() => bridgeDone, () => bridgeDone);
    await link;
    console.log(`${userId} ${reset ? "reset" : "got"} the invite link of ${room} through ${acting.ownerId}`);
    return link;
  }

  private async ask(account: ConnectedAccount, chat: MatrixRoomId, reset: boolean, hold: (bridgeDone: Promise<BridgeDone>) => void): Promise<string> {
    const bridge = account.bridge;
    const room = await this.commandRooms.commandRoom(bridge);
    const sent: { id?: string } = {};
    const answers = new Map<string, string | undefined>();
    let notice: string | undefined;
    const settled = this.events.next(event => {
      if (event.room_id !== room || event.sender !== bridge.botId) return false;
      if (event.type === "m.room.message") {
        notice = event.content.msgtype === "m.notice" ? event.content.body : undefined;
        return false;
      }
      const status = bridgeAnswer(event);
      if (!status) return false;
      answers.set(status.eventId, notice);
      notice = undefined;
      return status.eventId === sent.id;
    }, this.busyMs);
    const command = `${bridge.commandPrefix} sudo ${account.ownerId} doin ${chat} invite-link${reset ? " --reset" : ""}`;
    sent.id = await this.client.sendEvent(room, "m.room.message", { msgtype: "m.text", body: command }, this.relayBotId);
    hold(settled);
    if (!answers.has(sent.id) && !(await Promise.race([settled, sleep(this.waitMs, undefined, { ref: false })]))) {
      throw new ElementChatRefusal("WhatsApp has not answered within a minute and a half. Try again in a while.", 504);
    }
    const answer = answers.get(sent.id);
    if (answer?.startsWith(linkPrefix)) return answer.trim();
    throw new ElementChatRefusal(inviteLinkRefusal(answer ?? "no answer", account.displayName), 502);
  }
}

/** The bridge's answer for people: whatsmeow's errors (errors.go) come after "Failed to get invite link: ". */
export function inviteLinkRefusal(answer: string, number: string): string {
  if (answer.includes("permission to get the group's invite link")) {
    return `WhatsApp lets only group admins share this group's link, and ${number} is not one.`;
  }
  if (answer.includes("not participating in that group")) return `${number} is no longer in this group on WhatsApp.`;
  return `WhatsApp didn't give the link: ${answer.replace(/^Failed to get invite link: /, "")}`;
}

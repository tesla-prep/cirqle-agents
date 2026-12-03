import type { BridgeCommandRooms } from "../bridge-command-rooms.js";
import type { MatrixAppserviceClient } from "../matrix-client.js";
import type { ConnectedAccount, MatrixRoomId } from "../matrix-ids.js";
import type { AppserviceEventWaiter } from "./bridge-answers.js";
import { ElementChatRefusal } from "./element-chats.js";

/** Longer than whatsmeow waits for WhatsApp (75 s), so the bridge answers first, with the link or the timeout. */
const answerMs = 90_000;
const linkPrefix = "https://chat.whatsapp.com/";

/**
 * «Invite to group via link» (VLA-1722) through the bridge's own `invite-link`
 * command, run as one of our numbers in a command room of its own, so neither
 * the command nor the link shows in the chat:
 *
 *   relay bot ── "!wa sudo <owner> doin <chat> invite-link [--reset]" ──> its invite-links command room
 *                     bridge bot answers with the link or why not <──┘
 *
 * The answer does not point at its command, so requests go one at a time, and
 * after a request with no answer the next one uses a new room: a late answer
 * must never become another group's link.
 */
export class WhatsAppInviteLinks {
  private queue: Promise<string | undefined> = Promise.resolve(undefined);

  constructor(
    private readonly client: MatrixAppserviceClient,
    private readonly commandRooms: BridgeCommandRooms,
    private readonly events: AppserviceEventWaiter,
  ) {}

  link(account: ConnectedAccount, chat: MatrixRoomId, reset: boolean): Promise<string> {
    const link = this.queue.then(() => this.ask(account, chat, reset));
    this.queue = link.catch(() => undefined);
    return link;
  }

  private async ask(account: ConnectedAccount, chat: MatrixRoomId, reset: boolean): Promise<string> {
    const bridge = account.bridge;
    const room = await this.commandRooms.commandRoom(bridge);
    const answered = this.events.next(event => event.room_id === room && event.sender === bridge.botId && event.type === "m.room.message", answerMs);
    await this.client.sendText(room, `${bridge.commandPrefix} sudo ${account.ownerId} doin ${chat} invite-link${reset ? " --reset" : ""}`);
    const answer = (await answered)?.content.body;
    if (typeof answer !== "string") {
      await this.commandRooms.replaceCommandRoom(bridge).catch((error: Error) => console.error(`new ${bridge.name} invite-links command room failed`, error.message));
      throw new ElementChatRefusal("WhatsApp has not answered within a minute. Try again in a while.", 504);
    }
    if (answer.startsWith(linkPrefix)) return answer.trim();
    throw new ElementChatRefusal(inviteLinkRefusal(answer, account.displayName), 502);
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

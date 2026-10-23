import { z } from "zod";

import type { RoomStateEvent } from "./bridged-room-kind.js";
import type { BridgeName, MatrixUserId } from "./matrix-ids.js";

/**
 * Account space state CIRQLE Messenger reads: the bridge's users that are the
 * number or Telegram account itself, `{ "user_ids": [...] }`. What the owner
 * sends from the phone reaches Matrix from one of them, and belongs on our side
 * of the chat. A WhatsApp number writes as its phone-number ghost or, in most
 * chats now, as its LID ghost (`@whatsapp_lid-…`), which only the bridge's
 * database links to the number.
 */
export const numberUsersEventType = "com.cirqle.team_messenger.number_users";

const numberUsersSchema = z.object({ user_ids: z.array(z.string()) });

export function numberUsers(
  bridge: BridgeName,
  loginId: string,
  lids: readonly string[],
  serverName: string,
): MatrixUserId[] {
  return [loginId, ...lids.map(lid => `lid-${lid}`)].map(id => `@${bridge}_${id}:${serverName}` as MatrixUserId);
}

/** Whether the space already lists exactly these users. */
export function listsNumberUsers(content: RoomStateEvent["content"] | undefined, users: readonly MatrixUserId[]): boolean {
  const listed = numberUsersSchema.safeParse(content);
  if (!listed.success) return false;
  return listed.data.user_ids.length === users.length && users.every(userId => listed.data.user_ids.includes(userId));
}

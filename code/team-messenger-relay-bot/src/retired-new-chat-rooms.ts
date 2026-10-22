import { z } from "zod";

import type { MatrixAppserviceClient } from "./matrix-client.js";
import type { ConnectedAccount, MatrixRoomId } from "./matrix-ids.js";
import { isServiceUser } from "./staff-membership.js";

/** Owner's account data naming its «➕ Новый чат» room, kept to remember the room is retired. */
const newChatRoomType = "com.cirqle.team_messenger.new_chat_room";
const newChatRoomSchema = z.object({ roomId: z.string(), retired: z.boolean().optional() });

/**
 * Until 2026-10-23 each account had a room «➕ Новый чат» where staff typed
 * commands for new chats, groups and channels. Element's own buttons do all of
 * it now (element-chats/), so the room is retired once per account:
 *
 *   taken out of the account's spaces ──> staff and other local people leave it
 *   ──> the owner leaves ──> account data marks it retired
 */
export async function retireNewChatRoom(
  client: MatrixAppserviceClient,
  account: ConnectedAccount,
  spaces: readonly (MatrixRoomId | undefined)[],
  adminRoom: MatrixRoomId,
  serverName: string,
): Promise<void> {
  const stored = newChatRoomSchema.safeParse(await client.userAccountData(account.ownerId, newChatRoomType));
  if (!stored.success || stored.data.retired) return;
  const room = stored.data.roomId as MatrixRoomId;
  for (const space of spaces) {
    if (space) await client.sendState(space, "m.space.child", room, {}, account.ownerId).catch(() => undefined);
  }
  for (const { userId, membership } of await client.members(room, account.ownerId).catch(() => [])) {
    if (userId === account.ownerId || !userId.endsWith(`:${serverName}`) || isServiceUser(userId)) continue;
    if (membership === "join") await client.sendText(adminRoom, `!admin users force-leave-room ${userId} ${room}`);
    if (membership === "invite") await client.kick(room, userId, account.ownerId);
  }
  await client.leave(room, account.ownerId).catch(() => undefined);
  await client.setUserAccountData(account.ownerId, newChatRoomType, { roomId: room, retired: true });
  console.log(`${account.ownerId}: «➕ Новый чат» ${room} retired`);
}

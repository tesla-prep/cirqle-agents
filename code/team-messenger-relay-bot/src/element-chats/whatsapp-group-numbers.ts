import { z } from "zod";

import type { RoomStateEvent } from "../bridged-room-kind.js";
import type { MatrixAppserviceClient } from "../matrix-client.js";
import type { ConnectedAccount, MatrixRoomId, MatrixUserId } from "../matrix-ids.js";

/** The bridge gives WhatsApp group admins this power level (the group's creator 75). */
export const whatsAppAdminLevel = 50;

export const powerLevelsSchema = z.object({ users: z.record(z.string(), z.number()).optional(), users_default: z.number().optional() });

/** Our WhatsApp numbers in a room, and the room's state as the last of them sees it. */
export interface WhatsAppNumbersInRoom {
  state: RoomStateEvent[];
  inRoom: ConnectedAccount[];
}

/** Which of `accounts` are WhatsApp numbers in the room («Make group admin», «Invite to group via link»). */
export async function whatsAppNumbersIn(client: MatrixAppserviceClient, accounts: ConnectedAccount[], room: MatrixRoomId): Promise<WhatsAppNumbersInRoom> {
  let state: RoomStateEvent[] = [];
  const inRoom: ConnectedAccount[] = [];
  for (const account of accounts) {
    if (account.bridge.name !== "whatsapp") continue;
    const accountState = await client.roomState(room, account.ownerId).catch(() => undefined);
    if (!accountState || membershipIn(accountState, account.ownerId) !== "join") continue;
    state = accountState;
    inRoom.push(account);
  }
  return { state, inRoom };
}

/** A WhatsApp group or community (its parent group), not a private chat or a channel. */
export function isWhatsAppGroup(state: RoomStateEvent[], publishedBy?: MatrixUserId): boolean {
  const id = state.find(event => event.type === "m.bridge" && (!publishedBy || event.sender === publishedBy))?.content.channel?.id;
  return typeof id === "string" && id.endsWith("@g.us");
}

export function canWriteInRoom(state: RoomStateEvent[], userId: MatrixUserId): boolean {
  const levels = state.find(event => event.type === "m.room.power_levels")?.content;
  return membershipIn(state, userId) === "join" &&
    userLevel(levels, userId) >= (levels?.events?.["m.room.message"] ?? levels?.events_default ?? 0);
}

export async function connectedWhatsAppNumbers(inRoom: ConnectedAccount[], loginFor: (account: ConnectedAccount) => Promise<string | undefined>): Promise<{ account: ConnectedAccount; loginId: string }[]> {
  const connected: { account: ConnectedAccount; loginId: string }[] = [];
  for (const account of inRoom) {
    const loginId = await loginFor(account);
    if (loginId) connected.push({ account, loginId });
  }
  return connected;
}

export function isWhatsAppAdmin(state: RoomStateEvent[], userId: MatrixUserId): boolean {
  return userLevel(state.find(event => event.type === "m.room.power_levels")?.content, userId) >= whatsAppAdminLevel;
}

export function membershipIn(state: RoomStateEvent[], userId: MatrixUserId): string | undefined {
  return state.find(event => event.type === "m.room.member" && event.state_key === userId)?.content.membership;
}

export function userLevel(levels: z.infer<typeof powerLevelsSchema> | undefined, userId: MatrixUserId): number {
  return levels?.users?.[userId] ?? levels?.users_default ?? 0;
}

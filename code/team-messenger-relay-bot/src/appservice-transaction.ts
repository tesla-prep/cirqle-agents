import { z } from "zod";

import type { MatrixRoomId, MatrixUserId } from "./matrix-ids.js";
import { isServiceUser } from "./staff-membership.js";

export const appserviceTransactionSchema = z.object({
  events: z.array(
    z.object({
      type: z.string(),
      room_id: z.string(),
      sender: z.string(),
      state_key: z.string().optional(),
      content: z
        .object({ membership: z.string().optional(), msgtype: z.string().optional(), body: z.string().optional() })
        .loose(),
    }),
  ),
});

export type AppserviceTransaction = z.infer<typeof appserviceTransactionSchema>;
export type AppserviceEvent = AppserviceTransaction["events"][number];

/** A plain text message a person (not a bridge, bot or owner) wrote on this server. */
export function staffTextMessage(
  event: AppserviceEvent,
  serverName: string,
): { room: MatrixRoomId; text: string } | undefined {
  const sender = event.sender as MatrixUserId;
  if (event.type !== "m.room.message" || event.content.msgtype !== "m.text" || !event.content.body) return undefined;
  if (!sender.endsWith(`:${serverName}`) || isServiceUser(sender)) return undefined;
  return { room: event.room_id as MatrixRoomId, text: event.content.body };
}

export interface MembershipInvite {
  room: MatrixRoomId;
  invitee: MatrixUserId;
  inviter: MatrixUserId;
}

/** Invites addressed to account owners (the appservice's `@account_*` users). */
export function accountOwnerInvites(transaction: AppserviceTransaction): MembershipInvite[] {
  return transaction.events
    .filter(
      event =>
        event.type === "m.room.member" &&
        event.content.membership === "invite" &&
        event.state_key?.startsWith("@account_"),
    )
    .map(event => ({
      room: event.room_id as MatrixRoomId,
      invitee: event.state_key as MatrixUserId,
      inviter: event.sender as MatrixUserId,
    }));
}

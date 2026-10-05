import { z } from "zod";

import type { MatrixRoomId, MatrixUserId } from "./matrix-ids.js";

export const appserviceTransactionSchema = z.object({
  events: z.array(
    z.object({
      type: z.string(),
      room_id: z.string(),
      sender: z.string(),
      state_key: z.string().optional(),
      content: z.object({ membership: z.string().optional() }).loose(),
    }),
  ),
});

export type AppserviceTransaction = z.infer<typeof appserviceTransactionSchema>;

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

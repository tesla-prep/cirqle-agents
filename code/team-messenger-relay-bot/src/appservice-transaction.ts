import { z } from "zod";

import type { MatrixRoomId, MatrixUserId } from "./matrix-ids.js";
import { isServiceUser } from "./staff-membership.js";

/** Read receipts and typing (MSC2409), pushed when the registration has `receive_ephemeral`. */
const ephemeralSchema = z.array(
  z.object({ type: z.string(), room_id: z.string().optional(), content: z.record(z.string(), z.unknown()) }).loose(),
);

export const appserviceTransactionSchema = z.object({
  ephemeral: ephemeralSchema.optional(),
  "de.sorunome.msc2409.ephemeral": ephemeralSchema.optional(),
  events: z.array(
    z.object({
      type: z.string(),
      event_id: z.string().optional(),
      room_id: z.string(),
      /** The redacted event, in room versions before 11 (later ones carry it in content). */
      redacts: z.string().optional(),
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
export type EphemeralEvent = z.infer<typeof ephemeralSchema>[number];

/** tuwunel sends the stable `ephemeral`; older homeservers the MSC2409 name. */
export function ephemeralEvents(transaction: AppserviceTransaction): EphemeralEvent[] {
  return [...(transaction.ephemeral ?? []), ...(transaction["de.sorunome.msc2409.ephemeral"] ?? [])];
}

/** A plain text message a person (not a bridge, bot or owner) wrote on this server. */
export function staffTextMessage(
  event: AppserviceEvent,
  serverName: string,
): { room: MatrixRoomId; sender: MatrixUserId; text: string } | undefined {
  const sender = event.sender as MatrixUserId;
  if (event.type !== "m.room.message" || event.content.msgtype !== "m.text" || !event.content.body) return undefined;
  if (!sender.endsWith(`:${serverName}`) || isServiceUser(sender)) return undefined;
  return { room: event.room_id as MatrixRoomId, sender, text: event.content.body };
}

export interface MembershipInvite {
  room: MatrixRoomId;
  invitee: MatrixUserId;
  inviter: MatrixUserId;
}

/** Invites of contacts staff picked in Element (`@newchat_*`, element-chats.ts). */
export function contactInvites(transaction: AppserviceTransaction): (MembershipInvite & { isDirect: boolean })[] {
  return transaction.events
    .filter(
      event =>
        event.type === "m.room.member" &&
        event.content.membership === "invite" &&
        event.state_key?.startsWith("@newchat_"),
    )
    .map(event => ({
      room: event.room_id as MatrixRoomId,
      invitee: event.state_key as MatrixUserId,
      inviter: event.sender as MatrixUserId,
      isDirect: event.content.is_direct === true,
    }));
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

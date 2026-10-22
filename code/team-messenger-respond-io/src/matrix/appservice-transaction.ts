import { z } from "zod";

const roomEventSchema = z.object({
  type: z.string(),
  room_id: z.string(),
  sender: z.string(),
  event_id: z.string(),
  origin_server_ts: z.number(),
  state_key: z.string().optional(),
  content: z
    .object({
      msgtype: z.string().optional(),
      body: z.string().optional(),
      filename: z.string().optional(),
      url: z.string().optional(),
      geo_uri: z.string().optional(),
      info: z.object({ mimetype: z.string().optional() }).loose().optional(),
      "m.relates_to": z.object({ rel_type: z.string().optional(), event_id: z.string().optional() }).loose().optional(),
      // com.beeper.message_send_status, sent by the bridge for each message it takes from Matrix.
      status: z.string().optional(),
      reason: z.string().optional(),
      message: z.string().optional(),
      delivered_to_users: z.array(z.string()).optional(),
    })
    .loose(),
});

const receiptSchema = z.object({
  type: z.literal("m.receipt"),
  room_id: z.string(),
  content: z.record(z.string(), z.object({ "m.read": z.record(z.string(), z.object({ ts: z.number().optional() }).loose()).optional() }).loose()),
});

const ephemeralSchema = z.union([receiptSchema, z.object({ type: z.string() }).loose()]);

/** One `PUT /_matrix/app/v1/transactions/<id>` from the homeserver: timeline events and, with `receive_ephemeral`, receipts. */
export const appserviceTransactionSchema = z.object({
  events: z.array(roomEventSchema).default([]),
  ephemeral: z.array(ephemeralSchema).optional(),
  "de.sorunome.msc2409.ephemeral": z.array(ephemeralSchema).optional(),
});

export type RoomEvent = z.infer<typeof roomEventSchema>;
export type ReadReceipt = z.infer<typeof receiptSchema>;

export function readReceiptsOf(transaction: z.infer<typeof appserviceTransactionSchema>): ReadReceipt[] {
  const ephemeral = [...(transaction.ephemeral ?? []), ...(transaction["de.sorunome.msc2409.ephemeral"] ?? [])];
  return ephemeral.flatMap(event => {
    const receipt = receiptSchema.safeParse(event);
    return receipt.success ? [receipt.data] : [];
  });
}

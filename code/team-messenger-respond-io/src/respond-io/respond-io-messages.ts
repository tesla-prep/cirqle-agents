import { z } from "zod";

/** A Respond.io Phone Number custom channel names each contact by number, in E.164. */
export type RespondIoContactId = string & { readonly brand: "RespondIoContactId" };

const attachmentSchema = z.object({
  type: z.enum(["image", "video", "audio", "file"]),
  url: z.url(),
  mimeType: z.string().optional(),
  fileName: z.string().optional(),
  description: z.string().optional(),
});

const chatMessageSchemas = [
  z.object({ type: z.literal("text"), text: z.string().min(1) }),
  z.object({ type: z.literal("attachment"), attachment: attachmentSchema }),
  z.object({
    type: z.literal("location"),
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180),
    address: z.string().optional(),
  }),
] as const;

/** `POST <base>/message`: a manager's message in Respond.io, to go out from our number. */
export const managerMessageRequestSchema = z.object({
  channelId: z.string().min(1),
  contactId: z.string().min(1),
  message: z.discriminatedUnion("type", [
    ...chatMessageSchemas,
    z.object({ type: z.literal("quick_reply"), title: z.string().min(1), replies: z.array(z.string()).max(10) }),
  ]),
});

/** A message as Respond.io shows it in the conversation, in either direction. */
export type RespondIoChatMessage = z.infer<(typeof chatMessageSchemas)[number]>;
export type ManagerMessage = z.infer<typeof managerMessageRequestSchema>["message"];
export type RespondIoAttachment = z.infer<typeof attachmentSchema>;

type DeliveryStatus = { value: "sent" | "delivered" | "read" } | { value: "failed"; message: string };

/**
 * One item of `events` in the incoming webhook:
 * `message` from the customer, `message_echo` for our side's replies sent
 * outside Respond.io (Element, the phone), `message_status` for receipts.
 */
export type RespondIoEvent =
  | { type: "message" | "message_echo"; mId: string; timestamp: number; message: RespondIoChatMessage }
  | { type: "message_status"; mId: string; timestamp: number; status: DeliveryStatus };

export interface RespondIoContact {
  firstName?: string;
  phone: string;
}

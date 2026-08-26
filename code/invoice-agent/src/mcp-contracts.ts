import { z } from "zod";

const boundedText = z.string().trim().min(1).max(20_000);
const conversationTurnSchema = z
  .object({
    role: z.enum(["user", "assistant"]),
    text: boundedText,
  })
  .strict();

const attachmentSchema = z
  .object({
    mediaType: z.enum([
      "application/pdf",
      "image/jpeg",
      "image/png",
      "image/webp",
    ]),
    contentBase64: z.string().trim().min(1),
  })
  .strict();

// As in CRM and Stripe, the MCP caller owns conversation history and a stable
// requestId identifies one durable turn. The attachment is needed only when a
// new invoice source is opened (and may be repeated when retrying that turn).
export const invoiceQuestionSchema = z
  .object({
    requestId: z.string().trim().min(1).max(200),
    question: boundedText,
    conversation: z.array(conversationTurnSchema).max(20).optional(),
    attachment: attachmentSchema.optional(),
  })
  .strict();

export type InvoiceQuestion = z.infer<typeof invoiceQuestionSchema>;

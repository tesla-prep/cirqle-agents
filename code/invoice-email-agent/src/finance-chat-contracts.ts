import { z } from "zod";

// A file posted in the finance chat. The bytes stay in Telegram until the
// worker needs them.
export interface FinanceChatAttachment {
  fileId: string;
  mediaType: "application/pdf" | "image/jpeg" | "image/png" | "image/webp";
}
export interface FinanceChatMessage {
  updateId: string;
  // Absent for a file sent without a caption.
  privateObjectId?: string;
  userId: number;
  chatId: number;
  messageId: number;
  replyToMessageId?: number;
  attachment?: FinanceChatAttachment;
}
export const financeReplyBindingSchema = z.object({
  paymentRequestId: z.string(),
  reviewReference: z.string().nullable(),
}).strict();
export const financeChatOutputSchema = z.object({
  text: z.string().min(1).max(3500),
  action: z.enum(["none", "process", "reject", "correct", "clarify_sender", "submit_invoice"]),
  paymentRequestId: z.string().nullable(),
  provider: z.enum(["revolut", "mercury", "wise"]).nullable(),
  correction: z.string().min(1).max(5000).nullable(),
  // What a submitted invoice is called in later messages.
  invoice: z.object({
    invoiceNumber: z.string().trim().min(1).max(200).nullable(),
    supplierName: z.string().trim().min(1).max(500).nullable(),
  }).strict().nullable(),
}).strict();
export type FinanceChatOutput = z.infer<typeof financeChatOutputSchema>;
export const FINANCE_CHAT_WORKFLOW = "financeChatWorkflow";
export const FINANCE_CHAT_SIGNAL = "financeChatMessage";

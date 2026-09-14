import { z } from "zod";

export interface FinanceChatMessage {
  updateId: string;
  privateObjectId: string;
  userId: number;
  chatId: number;
  messageId: number;
  replyToMessageId?: number;
}
export const financeReplyBindingSchema = z.object({
  paymentRequestId: z.string(),
  reviewReference: z.string().nullable(),
}).strict();
export const financeChatOutputSchema = z.object({
  text: z.string().min(1).max(3500),
  action: z.enum(["none", "process", "reject", "correct", "clarify_sender"]),
  paymentRequestId: z.string().nullable(),
  provider: z.enum(["revolut", "mercury", "wise"]).nullable(),
  correction: z.string().min(1).max(5000).nullable(),
}).strict();
export type FinanceChatOutput = z.infer<typeof financeChatOutputSchema>;
export const FINANCE_CHAT_WORKFLOW = "financeChatWorkflow";
export const FINANCE_CHAT_SIGNAL = "financeChatMessage";

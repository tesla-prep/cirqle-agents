import type { PaymentWorkflowInput, RequesterReplySignal } from "../domain.js";

export const INVOICE_EMAIL_WORKFLOW_NAME = "invoiceEmailWorkflow";
export const GMAIL_NOTIFICATION_WORKFLOW_NAME = "gmailNotificationWorkflow";
export const INVOICE_EMAIL_SIGNALS = {
  requesterReply: "invoiceEmailRequesterReply",
  financeDecision: "invoiceEmailFinanceDecision",
  status: "invoiceEmailStatus",
} as const;

export interface GmailNotificationWorkflowInput {
  providerEventId: string;
  historyId: string;
  publishedAt: string;
}

export type PreparedGmailMessage =
  | { kind: "ignored" }
  | {
      kind: "reply";
      paymentRequestIds: readonly string[];
      reply: RequesterReplySignal;
    }
  | {
      kind: "payment_requests";
      requests: readonly PaymentWorkflowInput[];
    };

export function paymentWorkflowId(paymentRequestId: string): string {
  return `invoice-email:${paymentRequestId}`;
}

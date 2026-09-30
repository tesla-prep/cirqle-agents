export const PAYMENT_REQUEST_STATES = [
  "received",
  "verifying",
  "awaiting_requester",
  "awaiting_finance_review",
  "ready_for_submission",
  "awaiting_invoice_agent",
  "placed_for_payment",
  "awaiting_payment_status",
  "completed",
  "rejected",
  "cancelled",
  "operator_required",
] as const;
export type PaymentRequestState = (typeof PAYMENT_REQUEST_STATES)[number];

export interface PaymentRequestView {
  requestId: string;
  sourceChannel: "email" | "telegram";
  sourceConversationReference: string;
  batchReference?: string | undefined;
  senderContact: {
    email?: string | undefined;
    replyTo?: string | undefined;
  };
  state: PaymentRequestState;
  revision: number;
  missingItems: readonly string[];
  submissionId: string | null;
  reviewReference: string | null;
  terminalOutcome: string | null;
}

export interface PaymentRequestRevision {
  requestId: string;
  revision: number;
  state: PaymentRequestState;
  missingItems: readonly string[];
  data: Record<string, unknown>;
}

export interface PaymentWorkflowInput {
  paymentRequestId: string;
  sourceChannel: "email" | "telegram";
  sourceConversationReference: string;
  sourceMessageId: string;
  privateObjectId: string;
  supplementalPrivateObjectId?: string;
  mediaType: "text/plain" | "application/pdf" | "image/jpeg" | "image/png" | "image/webp";
  missingItems: readonly string[];
  duplicateFingerprint: string;
  businessTimeZone: string;
  businessHolidays: readonly string[];
  statusPollMs: number;
  reportingPollMs: number;
  // Set only for an invoice a finance approver submitted and named the bank for.
  requestedProvider?: "revolut" | "mercury" | "wise";
}

export interface RequesterReplySignal {
  idempotencyKey: string;
  messageId: string;
  privateObjectId: string;
  receivedAt: string;
  channel: "email" | "telegram";
  mediaType: PaymentWorkflowInput["mediaType"];
  supplementalPrivateObjectId?: string;
  actorReference: string;
  internalCorrection?: boolean;
  // The sender's file is a corrected version of the invoice.
  replacesInvoice?: boolean;
  conversationReference?: string;
  internetMessageReference?: string;
}

export interface FinanceDecisionSignal {
  idempotencyKey: string;
  approverReference: string;
  paymentRequestRevision: number;
  reviewReference: string;
  decision: "process" | "reject" | "clarify_sender" | "correct";
  correctionPrivateObjectId?: string;
  // Set when the correction is a corrected invoice file; its note, if any,
  // is the supplemental text.
  correctionMediaType?: Exclude<PaymentWorkflowInput["mediaType"], "text/plain">;
  correctionSupplementalPrivateObjectId?: string;
  provider?: "revolut" | "mercury" | "wise";
}

export interface InvoiceStatusSignal {
  submissionId: string;
  paymentRequestId: string;
  sequence: number;
  kind: string;
  state: string;
  data: Record<string, unknown>;
}

export interface JeffSubmissionView {
  schemaVersion: "1";
  submissionId: string;
  paymentRequestId: string;
  revision: number;
  state: string;
  nextAction: "wait" | "requester_clarification" | "finance_review" | "track_payment" | "operator" | "none";
  missingItems: readonly string[];
  questions: ReadonlyArray<{ field: string; question: string }>;
  providerOptions: readonly string[];
  messages: readonly string[];
  duplicate: boolean;
  draft?: {
    provider: string;
    draftReference: string;
    status: "drafted" | "payment_sent" | "missing";
  } | undefined;
  // Both arrive from Invoice Agent only after it starts sending them.
  selectedProvider?: "revolut" | "mercury" | "wise" | null | undefined;
  operatorReason?: string | undefined;
}

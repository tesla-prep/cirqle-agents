import type { PaymentRequestState } from "./domain.js";

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function invoiceLabel(paymentRequestId: string, facts: unknown): string {
  const number = nonEmptyString(
    (facts as { invoiceNumber?: unknown } | undefined)?.invoiceNumber,
  );
  if (number) return `Invoice ${number}`;
  return `Invoice ${paymentRequestId.length > 12 ? paymentRequestId.slice(-8) : paymentRequestId}`;
}

export function invoicePartyLabel(facts: unknown, senderEmail?: string): string {
  const values = facts as {
    supplierName?: unknown;
    paymentRecipientName?: unknown;
  } | undefined;
  return nonEmptyString(values?.supplierName)
    ?? nonEmptyString(values?.paymentRecipientName)
    ?? nonEmptyString(senderEmail)
    ?? "sender unknown";
}

const PAYMENT_REQUEST_STATE_LABELS: Readonly<Record<PaymentRequestState, string>> = {
  received: "Received",
  verifying: "Checking invoice",
  awaiting_requester: "Waiting for the sender's reply",
  awaiting_finance_review: "Waiting for your review",
  ready_for_submission: "Ready for Invoice Agent",
  awaiting_invoice_agent: "Invoice Agent is checking it",
  placed_for_payment: "Draft created; waiting for payment status",
  awaiting_payment_status: "Waiting for payment status",
  completed: "Completed",
  rejected: "Rejected",
  cancelled: "Cancelled",
  operator_required: "Manual review required",
};

export function paymentRequestStateLabel(state: PaymentRequestState): string {
  return PAYMENT_REQUEST_STATE_LABELS[state];
}

export function providerLabel(provider: string): string {
  return provider.length === 0
    ? provider
    : `${provider[0]!.toLocaleUpperCase()}${provider.slice(1)}`;
}

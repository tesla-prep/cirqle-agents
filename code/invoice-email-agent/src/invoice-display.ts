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

// Invoice Agent reports why it stopped as a code. Jeff turns the code into a
// fact he can explain; an unknown code still reads as a plain stop.
const OPERATOR_REASON_FACTS: Readonly<Record<string, (bank: string) => string>> = {
  auth: bank => `Invoice Agent could not sign in to ${bank}.`,
  idempotency: bank => `${bank} reported a conflict with an earlier draft request for this invoice.`,
  in_progress: bank => `${bank} is still processing an earlier draft request for this invoice.`,
  invalid_output: () => "Invoice Agent produced a result it could not use.",
  provider: bank => `${bank} returned an error Invoice Agent cannot resolve.`,
  unknown_outcome: bank => `${bank} did not confirm whether the draft was created.`,
  verification: bank => `${bank} created a draft that Invoice Agent could not verify against the invoice.`,
  draft_missing: bank => `${bank} no longer holds a payable draft for this invoice: it was deleted, declined, cancelled or returned.`,
  other_bank_draft: () => "The bank change was stopped because another bank may already hold a draft for this invoice.",
  earlier_version_draft: bank => `The supplier sent a corrected invoice, but ${bank} may already hold a draft for the earlier version, so it was not replaced.`,
  command_failed: () => "Invoice Agent failed repeatedly on the last instruction.",
  not_invoice: () => "Invoice Agent decided the document is not an invoice.",
};

export function operatorReasonFact(reason: string | undefined, provider: string | null | undefined): string {
  const bank = provider ? providerLabel(provider) : "the bank";
  return OPERATOR_REASON_FACTS[reason ?? ""]?.(bank)
    ?? "Invoice Agent stopped with a result Jeff cannot interpret.";
}

export function providerLabel(provider: string): string {
  return provider.length === 0
    ? provider
    : `${provider[0]!.toLocaleUpperCase()}${provider.slice(1)}`;
}

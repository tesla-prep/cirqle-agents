import { z } from "zod";

import { invoiceDataSchema } from "../../invoice-domain.js";
import {
  paymentRailSchema,
  paymentRecipientTypeSchema,
  providerFieldValuesSchema,
  type PaymentRecipientType,
} from "../../payment-draft-domain.js";
import { SavedRecipientSelectionSchema } from "../shared/contracts.js";
import { hasControlCharacters } from "../shared/text.js";

const RevisionIdSchema = z.string().min(1).max(200)
  .refine(value => value.trim().length > 0 && !hasControlCharacters(value));

export type RevolutRecipientType = PaymentRecipientType;

export const CreateRevolutInvoicePaymentDraftInputSchema = z.object({
  inputRevisionId: RevisionIdSchema,
  invoice: invoiceDataSchema,
  recipientType: paymentRecipientTypeSchema,
  paymentRail: paymentRailSchema.nullable().optional(),
  providerFields: providerFieldValuesSchema.optional().default({}),
  transferReasonCode: z.string().trim().min(1).max(100).nullable().optional(),
  savedRecipient: SavedRecipientSelectionSchema.optional(),
}).strict();

export interface CreateRevolutInvoicePaymentDraftResult {
  schemaVersion: "1";
  inputRevisionId: string;
  status: "draft_created";
  provider: "revolut";
  draftId: string;
  idempotentReplay: boolean;
}

export type RevolutDraftErrorCode =
  | "invalid_params"
  | "saved_recipient_not_found"
  | "revolut_source_account_not_found"
  | "revolut_source_account_ambiguous"
  | "revolut_counterparty_ambiguous"
  | "revolut_payment_method_not_found"
  | "revolut_payment_method_ambiguous"
  | "revolut_counterparty_details_required"
  | "revolut_counterparty_creation_in_progress"
  | "revolut_counterparty_outcome_unknown"
  | "revolut_counterparty_verification_failed"
  | "revolut_transfer_reason_required"
  | "revolut_transfer_reason_invalid"
  | "idempotency_conflict"
  | "draft_creation_in_progress"
  | "revolut_draft_outcome_unknown"
  | "revolut_auth_unavailable"
  | "rate_limited"
  | "revolut_provider_error"
  | "revolut_draft_verification_failed";

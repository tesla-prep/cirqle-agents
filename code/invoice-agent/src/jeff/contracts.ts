import { z } from "zod";

import { paymentDraftProviderSchema } from "../payment-draft-domain.js";

export const jeffOpaqueIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);

const schemaVersion = z.literal("1");
const mediaType = z.enum([
  "text/plain",
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/webp",
]);

const jeffPrivateObjectSourceSchema = z
  .object({
    kind: z.literal("private_object"),
    privateObjectId: jeffOpaqueIdSchema,
    mediaType,
    supplementalText: z.string().trim().min(1).max(20_000).optional(),
  })
  .strict();

const jeffSubmitSchema = z
  .object({
    schemaVersion,
    paymentRequestId: jeffOpaqueIdSchema,
    paymentRequestRevision: z.number().int().positive(),
    idempotencyKey: jeffOpaqueIdSchema,
    source: z.discriminatedUnion("kind", [
      z
        .object({
          kind: z.literal("text"),
          text: z.string().trim().min(1).max(100_000),
        })
        .strict(),
      jeffPrivateObjectSourceSchema,
    ]),
    // Present only when a finance approver named the bank with the invoice.
    provider: paymentDraftProviderSchema.optional(),
  })
  .strict();

const jeffAnswerSchema = z
  .object({
    schemaVersion,
    expectedRevision: z.number().int().positive(),
    idempotencyKey: jeffOpaqueIdSchema,
    text: z.string().trim().min(1).max(5_000),
    // A corrected invoice from the sender replaces the saved one.
    source: jeffPrivateObjectSourceSchema.optional(),
  })
  .strict();

const jeffProviderSchema = z
  .object({
    schemaVersion,
    expectedRevision: z.number().int().positive(),
    idempotencyKey: jeffOpaqueIdSchema,
    provider: paymentDraftProviderSchema,
  })
  .strict();

const jeffCancelSchema = z
  .object({
    schemaVersion,
    expectedRevision: z.number().int().positive(),
    idempotencyKey: jeffOpaqueIdSchema,
  })
  .strict();

const jeffProviderStatusSchema = z
  .object({
    schemaVersion,
    expectedRevision: z.number().int().positive(),
    idempotencyKey: jeffOpaqueIdSchema,
    provider: paymentDraftProviderSchema,
    draftReference: jeffOpaqueIdSchema,
    status: z.enum(["drafted", "payment_sent", "missing"]),
    observedAt: z.string().datetime({ offset: true }),
  })
  .strict();

// Why Invoice Agent stopped a submission for a human; Jeff explains it.
export const jeffOperatorReasonSchema = z.enum([
  "auth",
  "idempotency",
  "in_progress",
  "invalid_output",
  "provider",
  "unknown_outcome",
  "verification",
  "draft_missing",
  "other_bank_draft",
  "earlier_version_draft",
  "command_failed",
  "not_invoice",
  "unexpected_outcome",
]);
export type JeffOperatorReason = z.infer<typeof jeffOperatorReasonSchema>;

export const jeffSubmissionStateSchema = z.enum([
  "received",
  "analyzing",
  "awaiting_clarification",
  "awaiting_finance_review",
  "creating_draft",
  "drafted",
  "awaiting_payment_status",
  "payment_sent",
  "cancelled",
  "operator_required",
  "failed",
]);


export interface JeffSubmissionResponse {
  schemaVersion: "1";
  submissionId: string;
  paymentRequestId: string;
  revision: number;
  state: z.infer<typeof jeffSubmissionStateSchema>;
  nextAction:
    | "wait"
    | "requester_clarification"
    | "finance_review"
    | "track_payment"
    | "operator"
    | "none";
  missingItems: readonly string[];
  questions: ReadonlyArray<{ field: string; question: string }>;
  providerOptions: readonly string[];
  messages: readonly string[];
  duplicate: boolean;
  draft?: {
    provider: string;
    draftReference: string;
    status: "drafted" | "payment_sent" | "missing";
  };
  selectedProvider: z.infer<typeof paymentDraftProviderSchema> | null;
  operatorReason?: JeffOperatorReason;
}

export const jeffCommandSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("submit"), input: jeffSubmitSchema }).strict(),
  z.object({ action: z.literal("answer"), input: jeffAnswerSchema }).strict(),
  z.object({ action: z.literal("choose-provider"), input: jeffProviderSchema }).strict(),
  z.object({ action: z.literal("cancel"), input: jeffCancelSchema }).strict(),
  z.object({ action: z.literal("provider-status"), input: jeffProviderStatusSchema }).strict(),
]);
export type JeffCommand = z.infer<typeof jeffCommandSchema>;

// A draft Invoice Agent created for a Jeff submission and now watches until
// the bank reports it paid or gone.
export interface JeffTrackedDraft {
  submissionId: string;
  provider: z.infer<typeof paymentDraftProviderSchema>;
  draftReference: string;
}

export interface JeffCommandJob {
  submissionId: string;
  commandId: string;
  privateObjectId: string;
  fingerprint: string;
}

export const JEFF_COMMAND_WORKFLOW = "jeffInvoiceCommandWorkflow";

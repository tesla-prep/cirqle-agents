import { z } from "zod";

import { paymentDraftProviderSchema } from "../payment-draft-domain.js";

const jeffOpaqueIdSchema = z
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

export const jeffSubmitSchema = z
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
      z
        .object({
          kind: z.literal("private_object"),
          privateObjectId: jeffOpaqueIdSchema,
          mediaType,
          supplementalText: z.string().trim().min(1).max(20_000).optional(),
        })
        .strict(),
    ]),
    provider: paymentDraftProviderSchema.optional(),
  })
  .strict();

export const jeffAnswerSchema = z
  .object({
    schemaVersion,
    expectedRevision: z.number().int().positive(),
    idempotencyKey: jeffOpaqueIdSchema,
    text: z.string().trim().min(1).max(5_000),
  })
  .strict();

export const jeffProviderSchema = z
  .object({
    schemaVersion,
    expectedRevision: z.number().int().positive(),
    idempotencyKey: jeffOpaqueIdSchema,
    provider: paymentDraftProviderSchema,
  })
  .strict();

export const jeffCancelSchema = z
  .object({
    schemaVersion,
    expectedRevision: z.number().int().positive(),
    idempotencyKey: jeffOpaqueIdSchema,
  })
  .strict();

export const jeffProviderStatusSchema = z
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

export const jeffSubmissionStateSchema = z.enum([
  "received",
  "analyzing",
  "awaiting_clarification",
  "awaiting_finance_review",
  "awaiting_tax_form",
  "awaiting_recipient_approval",
  "ready_for_draft",
  "creating_draft",
  "drafted",
  "awaiting_payment_status",
  "payment_sent",
  "cancelled",
  "operator_required",
  "failed",
]);

export type JeffSubmit = z.infer<typeof jeffSubmitSchema>;
export type JeffAnswer = z.infer<typeof jeffAnswerSchema>;
export type JeffProviderChoice = z.infer<typeof jeffProviderSchema>;
export type JeffCancel = z.infer<typeof jeffCancelSchema>;
export type JeffProviderStatus = z.infer<typeof jeffProviderStatusSchema>;
export type JeffSubmissionState = z.infer<typeof jeffSubmissionStateSchema>;

export interface JeffSubmissionResponse {
  schemaVersion: "1";
  submissionId: string;
  paymentRequestId: string;
  revision: number;
  state: JeffSubmissionState;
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
}

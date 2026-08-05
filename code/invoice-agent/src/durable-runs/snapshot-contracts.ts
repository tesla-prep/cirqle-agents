import { z } from "zod";

import {
  analyzeInvoiceInputSchema,
  analyzeInvoiceResultSchema,
  invoiceFieldSchema,
} from "../invoice-domain.js";
import {
  approvalIdSchema,
  commandIdSchema,
  deliveryIdSchema,
  inputRevisionIdSchema,
  receiptIdSchema,
  resultIdSchema,
  runIdSchema,
  snapshotIdSchema,
} from "./identifiers.js";

const invoiceWorkflowStateSchema = z.enum([
  "queued",
  "analyzing",
  "awaiting_clarification",
  "awaiting_approval",
  "creating_draft",
  "completed",
  "not_invoice",
  "cancelled",
  "operator_required",
  "failed",
]);
const revisionReferenceSchema = z
  .object({
    runId: runIdSchema,
    snapshotId: snapshotIdSchema,
    inputRevisionId: inputRevisionIdSchema,
  })
  .strict();

export const createSourceResponseSchema = z.discriminatedUnion("status", [
  revisionReferenceSchema.extend({ status: z.literal("created") }).strict(),
  revisionReferenceSchema.extend({ status: z.literal("existing") }).strict(),
  z.object({ status: z.literal("busy") }).strict(),
]);
export const openRunResponseSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("none") }).strict(),
  revisionReferenceSchema
    .extend({ status: z.literal("open"), state: invoiceWorkflowStateSchema })
    .strict(),
]);
export const clarificationResponseSchema = revisionReferenceSchema
  .extend({ commandId: commandIdSchema })
  .strict();
export const commandResponseSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("approve"),
      commandId: commandIdSchema,
      approvalId: approvalIdSchema,
    })
    .strict(),
  z
    .object({
      kind: z.enum(["reject", "cancel", "status"]),
      commandId: commandIdSchema,
    })
    .strict(),
]);
export const analysisInputResponseSchema = analyzeInvoiceInputSchema;
export const analysisActivityResponseSchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("needs_clarification"),
      resultId: resultIdSchema,
      snapshotId: snapshotIdSchema,
      inputRevisionId: inputRevisionIdSchema,
      missingFields: z.array(invoiceFieldSchema),
      deliveryId: deliveryIdSchema,
    })
    .strict(),
  z
    .object({
      status: z.literal("analysis_complete"),
      resultId: resultIdSchema,
      snapshotId: snapshotIdSchema,
      inputRevisionId: inputRevisionIdSchema,
      deliveryId: deliveryIdSchema,
    })
    .strict(),
  z
    .object({
      status: z.literal("not_invoice"),
      resultId: resultIdSchema,
      deliveryId: deliveryIdSchema,
    })
    .strict(),
]);
export const prepareReviewResponseSchema = z
  .object({ deliveryId: deliveryIdSchema })
  .strict();
export const approvalValidationResponseSchema = z.discriminatedUnion(
  "status",
  [
    z.object({ status: z.literal("valid") }).strict(),
    z
      .object({
        status: z.literal("rejected"),
        reason: z.enum(["stale", "unauthorized", "invalid"]),
        deliveryId: deliveryIdSchema.optional(),
      })
      .strict(),
  ],
);
export const approvedDraftInputSchema = z
  .object({
    invoice: analyzeInvoiceResultSchema.options[0].shape.invoice,
    transferReasonCode: z.string().trim().min(1).max(100).optional(),
  })
  .strict();
export const draftCreatedResponseSchema = z
  .object({ receiptId: receiptIdSchema, deliveryId: deliveryIdSchema })
  .strict();
export const draftClarificationResponseSchema = z
  .object({
    resultId: resultIdSchema,
    snapshotId: snapshotIdSchema,
    inputRevisionId: inputRevisionIdSchema,
    deliveryId: deliveryIdSchema,
  })
  .strict();
export const draftOperatorResponseSchema = z
  .object({
    receiptId: receiptIdSchema,
    deliveryId: deliveryIdSchema.optional(),
  })
  .strict();
export const deliveryReservationSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("confirmed") }).strict(),
  z.object({ status: z.literal("operator_required") }).strict(),
  z
    .object({
      status: z.literal("send"),
      reservationToken: z.string().min(1).max(200),
      telegramChatId: z.number().int(),
      text: z.string().min(1).max(20_000),
    })
    .strict(),
]);
export const finalizeResponseSchema = z
  .object({ deliveryId: deliveryIdSchema.optional() })
  .strict();
export const emptyResponseSchema = z.object({}).strict();

export type CreateSourceResponse = z.infer<typeof createSourceResponseSchema>;
export type OpenRunResponse = z.infer<typeof openRunResponseSchema>;
export type DeliveryReservation = z.infer<typeof deliveryReservationSchema>;

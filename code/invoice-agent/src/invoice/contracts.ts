import { z } from "zod";

import {
  analyzeInvoiceInputSchema,
  analyzeInvoiceResultSchema,
} from "../invoice-domain.js";
import {
  paymentDraftProviderSchema,
} from "../payment-draft-domain.js";
import {
  commandIdSchema,
  deliveryIdSchema,
  inputRevisionIdSchema,
  runIdSchema,
  snapshotIdSchema,
} from "./identifiers.js";
import { INVOICE_WORKFLOW_STATES } from "./workflow-contracts.js";

const invoiceWorkflowStateSchema = z.enum(INVOICE_WORKFLOW_STATES);
const revisionReferenceSchema = z
  .object({
    runId: runIdSchema,
    snapshotId: snapshotIdSchema,
    inputRevisionId: inputRevisionIdSchema,
  })
  .strict();

export const createSourceResponseSchema = z.discriminatedUnion("status", [
  revisionReferenceSchema
    .extend({
      status: z.literal("created"),
      draftProvider: paymentDraftProviderSchema.optional(),
    })
    .strict(),
  revisionReferenceSchema
    .extend({
      status: z.literal("existing"),
      draftProvider: paymentDraftProviderSchema.optional(),
    })
    .strict(),
  z.object({ status: z.literal("busy") }).strict(),
]);
export const openRunResponseSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("none") }).strict(),
  revisionReferenceSchema
    .extend({
      status: z.literal("open"),
      state: invoiceWorkflowStateSchema,
      draftProvider: paymentDraftProviderSchema.optional(),
      matchesSourceUpdate: z.boolean().optional(),
    })
    .strict(),
]);
export const invoiceMessagesResponseSchema = z
  .object({
    state: invoiceWorkflowStateSchema,
    messages: z
      .array(
        z
          .object({
            deliveryId: deliveryIdSchema,
            purpose: z.string().min(1).max(100),
            text: z.string().min(1).max(20_000),
          })
          .strict(),
      )
      .max(200),
  })
  .strict();
export const clarificationResponseSchema = revisionReferenceSchema
  .extend({ commandId: commandIdSchema })
  .strict();
export const commandResponseSchema = z.discriminatedUnion("kind", [
  revisionReferenceSchema
    .extend({
      kind: z.literal("provider"),
      commandId: commandIdSchema,
      provider: paymentDraftProviderSchema,
    })
    .strict(),
  z
    .object({
      kind: z.enum(["reject", "cancel"]),
      commandId: commandIdSchema,
    })
    .strict(),
]);
export const analysisInputResponseSchema = analyzeInvoiceInputSchema;
export const analysisActivityResponseSchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("needs_clarification"),
      deliveryId: deliveryIdSchema,
    })
    .strict(),
  z
    .object({
      status: z.literal("analysis_complete"),
      deliveryId: deliveryIdSchema,
    })
    .strict(),
  z
    .object({
      status: z.literal("not_invoice"),
      deliveryId: deliveryIdSchema,
    })
    .strict(),
]);
export const draftInputResponseSchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("ready"),
      invoice: analyzeInvoiceResultSchema.options[0].shape.invoice,
      provider: paymentDraftProviderSchema,
      transferReasonCode: z.string().trim().min(1).max(100).optional(),
    })
    .strict(),
  z
    .object({
      status: z.literal("rejected"),
      deliveryId: deliveryIdSchema,
    })
    .strict(),
]);
export const draftCreatedResponseSchema = z
  .object({ deliveryId: deliveryIdSchema })
  .strict();
export const draftClarificationResponseSchema = z
  .object({
    snapshotId: snapshotIdSchema,
    inputRevisionId: inputRevisionIdSchema,
    deliveryId: deliveryIdSchema,
  })
  .strict();
export const draftOperatorResponseSchema = z
  .object({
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

export type InvoiceMessagesResponse = z.infer<
  typeof invoiceMessagesResponseSchema
>;
export type CreateSourceResponse = z.infer<typeof createSourceResponseSchema>;
export type OpenRunResponse = z.infer<typeof openRunResponseSchema>;
export type DeliveryReservation = z.infer<typeof deliveryReservationSchema>;

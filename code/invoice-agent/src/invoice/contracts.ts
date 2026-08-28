import { z } from "zod";

import { paymentDraftProviderSchema } from "../payment-draft-domain.js";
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
      status: z.enum(["created", "existing"]),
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
export const commandResponseSchema = z
  .object({
    kind: z.enum(["reject", "cancel"]),
    commandId: commandIdSchema,
  })
  .strict();
export const invoiceSourceResponseSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("text"),
    inputRevisionId: inputRevisionIdSchema,
    text: z.string().min(1).max(100_000),
    draftProvider: paymentDraftProviderSchema.optional(),
  }).strict(),
  z.object({
    kind: z.literal("attachment"),
    inputRevisionId: inputRevisionIdSchema,
    mediaType: z.enum([
      "application/pdf",
      "image/jpeg",
      "image/png",
      "image/webp",
    ]),
    byteLength: z.number().int().positive().max(10 * 1024 * 1024),
    supplementalText: z.string().min(1).max(20_000).optional(),
    draftProvider: paymentDraftProviderSchema.optional(),
  }).strict(),
]);
export const draftCreatedResponseSchema = z
  .object({ deliveryId: deliveryIdSchema })
  .strict();
export const draftOperatorResponseSchema = z
  .object({ deliveryId: deliveryIdSchema.optional() })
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
export type InvoiceSourceMetadata = z.infer<typeof invoiceSourceResponseSchema>;

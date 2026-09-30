import { z } from "zod";

import { invoiceDataSchema } from "../../invoice-domain.js";
import {
  paymentRailSchema,
  paymentRecipientTypeSchema,
  providerFieldValuesSchema,
} from "../../payment-draft-domain.js";
import { hasControlCharacters } from "./text.js";

const RevisionIdSchema = z.string().min(1).max(200)
  .refine(value => value.trim().length > 0 && !hasControlCharacters(value));

// The saved bank recipient the model chose; the workflow pays only this one.
export const SavedRecipientSelectionSchema = z.object({
  providerRecipientId: z.string().min(1).max(200),
  providerMethodId: z.string().min(1).max(200).nullable(),
}).strict();
export type SavedRecipientSelection = z.infer<typeof SavedRecipientSelectionSchema>;

const ProviderDraftInputSchema = z.object({
  inputRevisionId: RevisionIdSchema,
  invoice: invoiceDataSchema,
  recipientType: paymentRecipientTypeSchema,
  providerFields: providerFieldValuesSchema.optional().default({}),
  savedRecipient: SavedRecipientSelectionSchema.optional(),
}).strict();

export const CreateMercuryInvoicePaymentDraftInputSchema = ProviderDraftInputSchema.extend({
  paymentRail: z.enum(["ach", "domesticWire", "internationalWire"]),
}).strict();
export const CreateWiseInvoicePaymentDraftInputSchema = ProviderDraftInputSchema.extend({
  paymentRail: paymentRailSchema.nullable().optional(),
}).strict();

interface ProviderDraftResult {
  schemaVersion: "1";
  inputRevisionId: string;
  status: "draft_created";
  draftId: string;
  idempotentReplay: boolean;
}

export interface CreateMercuryInvoicePaymentDraftResult
extends ProviderDraftResult {
  provider: "mercury";
}

export interface CreateWiseInvoicePaymentDraftResult
extends ProviderDraftResult {
  provider: "wise";
}

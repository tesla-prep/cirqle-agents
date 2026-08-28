import { z } from "zod";

import { invoiceDataSchema } from "../../invoice-domain.js";
import { hasControlCharacters } from "./text.js";

const RevisionIdSchema = z.string().min(1).max(200)
  .refine(value => value.trim().length > 0 && !hasControlCharacters(value));

const ProviderDraftInputSchema = z.object({
  inputRevisionId: RevisionIdSchema,
  invoice: invoiceDataSchema,
}).strict();

export const CreateMercuryInvoicePaymentDraftInputSchema = ProviderDraftInputSchema;
export const CreateWiseInvoicePaymentDraftInputSchema = ProviderDraftInputSchema;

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

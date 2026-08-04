import { z } from "zod";

const decimalAmountSchema = z.string().regex(/^\d+(?:\.\d{1,4})?$/);
const isoCurrencySchema = z.string().regex(/^[A-Z]{3}$/);
const isoDateSchema = z.string().date();

const invoiceDataSchema = z.object({
  supplier: z.string().trim().min(1).optional(),
  invoiceNumber: z.string().trim().min(1).optional(),
  invoiceDate: isoDateSchema.optional(),
  amount: decimalAmountSchema.optional(),
  currency: isoCurrencySchema.optional(),
  dueDate: isoDateSchema.optional(),
  paymentReference: z.string().trim().min(1).optional(),
  iban: z.string().trim().min(1).optional(),
  bicSwift: z.string().trim().min(1).optional(),
  accountNumber: z.string().trim().min(1).optional(),
  routingCode: z.string().trim().min(1).optional(),
  bankName: z.string().trim().min(1).optional(),
});

const completeInvoiceDataSchema = invoiceDataSchema.extend({
  supplier: z.string().trim().min(1),
  amount: decimalAmountSchema,
  currency: isoCurrencySchema,
  paymentReference: z.string().trim().min(1),
});

const invoiceEvidenceSchema = z.object({
  field: z.string().trim().min(1),
  confidence: z.number().min(0).max(1),
  sourceReference: z.string().trim().min(1),
  observedValue: z.string().optional(),
});

const analysisIdentitySchema = z.object({
  inputRevisionId: z.uuid(),
  evidence: z.array(invoiceEvidenceSchema),
});

export const analyzeInvoiceResultSchema = z.discriminatedUnion("status", [
  analysisIdentitySchema.extend({
    status: z.literal("analysis_complete"),
    invoice: completeInvoiceDataSchema,
    blockingAmbiguities: z.array(z.string()).max(0),
  }),
  analysisIdentitySchema.extend({
    status: z.literal("needs_clarification"),
    partialInvoice: invoiceDataSchema,
    missingFields: z.array(z.string().trim().min(1)).min(1),
    questions: z.array(z.string().trim().min(1)).min(1),
  }),
  analysisIdentitySchema.extend({
    status: z.literal("not_invoice"),
  }),
]);

export const invoiceAgentFinalOutputSchema = z.object({
  result: analyzeInvoiceResultSchema,
});

export const clarificationContextSchema = z.object({
  partialInvoice: invoiceDataSchema,
  missingFields: z.array(z.string().trim().min(1)).min(1),
  questions: z.array(z.string().trim().min(1)).min(1),
  latestAnswer: z.string().trim().min(1).optional(),
  attachment: z
    .object({
      attachmentId: z.string().trim().min(1),
      mediaType: z.enum([
        "application/pdf",
        "image/jpeg",
        "image/png",
        "image/webp",
      ]),
      expiresAt: z.string().datetime({ offset: true }),
    })
    .optional(),
});

export const clarificationRecordSchema = z.object({
  chatId: z.number().int(),
  inputRevisionId: z.uuid(),
  context: clarificationContextSchema.omit({ latestAnswer: true }),
  expiresAtEpochMs: z.number().int().positive(),
});

const analyzeInvoiceSourceSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("text"),
    text: z.string().trim().min(1),
  }),
  z.object({
    type: z.literal("attachment"),
    attachmentId: z.string().trim().min(1),
    mediaType: z.enum([
      "application/pdf",
      "image/jpeg",
      "image/png",
      "image/webp",
    ]),
    caption: z.string().trim().min(1).optional(),
  }),
]);

export const analyzeInvoiceInputSchema = z.object({
  inputRevisionId: z.uuid(),
  source: analyzeInvoiceSourceSchema,
  clarification: clarificationContextSchema.optional(),
});

export type CompleteInvoiceData = z.infer<typeof completeInvoiceDataSchema>;
export type InvoiceEvidence = z.infer<typeof invoiceEvidenceSchema>;
export type AnalyzeInvoiceInput = z.infer<typeof analyzeInvoiceInputSchema>;
export type AnalyzeInvoiceResult = z.infer<typeof analyzeInvoiceResultSchema>;
export type ClarificationContext = z.infer<typeof clarificationContextSchema>;
export type ClarificationRecord = z.infer<typeof clarificationRecordSchema>;

import { z } from "zod";

export const INVOICE_FIELDS = [
  "supplierName",
  "supplierAddress",
  "supplierTaxId",
  "supplierRegistrationId",
  "paymentRecipientName",
  "paymentRecipientEmail",
  "paymentRecipientAccountType",
  "paymentRecipientAddressLine1",
  "paymentRecipientAddressCity",
  "paymentRecipientAddressState",
  "paymentRecipientAddressPostCode",
  "paymentRecipientAddressCountry",
  "invoiceNumber",
  "invoiceDate",
  "amount",
  "currency",
  "dueDate",
  "paymentReference",
  "paymentPurpose",
  "iban",
  "bicSwift",
  "accountNumber",
  "routingCode",
  "bankName",
  "bankCountry",
] as const;

const supportedMediaTypeSchema = z.enum([
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/webp",
]);
const nullableInvoiceValueSchema = z.string().trim().min(1).max(10_000).nullable();

const inputRevisionIdSchema = z
  .string()
  .min(1)
  .max(200)
  .refine(
    (value) =>
      value.trim().length > 0 &&
      ![...value].some((character) => {
        const codePoint = character.codePointAt(0) ?? 0;
        return codePoint <= 31 || codePoint === 127;
      }),
  );

const invoiceFieldSchema = z.enum(INVOICE_FIELDS);

export const invoiceDataSchema = z
  .object({
    supplierName: nullableInvoiceValueSchema,
    supplierAddress: nullableInvoiceValueSchema,
    supplierTaxId: nullableInvoiceValueSchema,
    supplierRegistrationId: nullableInvoiceValueSchema,
    paymentRecipientName: nullableInvoiceValueSchema,
    paymentRecipientEmail: nullableInvoiceValueSchema,
    paymentRecipientAccountType: nullableInvoiceValueSchema,
    paymentRecipientAddressLine1: nullableInvoiceValueSchema,
    paymentRecipientAddressCity: nullableInvoiceValueSchema,
    paymentRecipientAddressState: nullableInvoiceValueSchema,
    paymentRecipientAddressPostCode: nullableInvoiceValueSchema,
    paymentRecipientAddressCountry: nullableInvoiceValueSchema,
    invoiceNumber: nullableInvoiceValueSchema,
    invoiceDate: nullableInvoiceValueSchema,
    amount: nullableInvoiceValueSchema,
    currency: nullableInvoiceValueSchema,
    dueDate: nullableInvoiceValueSchema,
    paymentReference: nullableInvoiceValueSchema,
    paymentPurpose: nullableInvoiceValueSchema,
    iban: nullableInvoiceValueSchema,
    bicSwift: nullableInvoiceValueSchema,
    accountNumber: nullableInvoiceValueSchema,
    routingCode: nullableInvoiceValueSchema,
    bankName: nullableInvoiceValueSchema,
    bankCountry: nullableInvoiceValueSchema,
  })
  .strict();

const evidenceItemSchema = z
  .object({
    source: z.enum(["document", "clarification"]),
    page: z.number().int().positive().nullable(),
    text: z.string().trim().min(1),
  })
  .strict();

const fieldAssessmentSchema = z
  .object({
    field: invoiceFieldSchema,
    confidence: z.enum(["high", "medium", "low"]),
    evidence: z.array(evidenceItemSchema).min(1).max(4),
  })
  .strict();

const clarificationQuestionSchema = z
  .object({
    field: invoiceFieldSchema,
    question: z.string().trim().min(1),
  })
  .strict();

const clarificationContextSchema = z
  .object({
    partialInvoice: invoiceDataSchema,
    missingFields: z.array(invoiceFieldSchema).max(INVOICE_FIELDS.length),
    fieldAssessments: z
      .array(fieldAssessmentSchema)
      .max(INVOICE_FIELDS.length),
    answers: z
      .array(
        z
          .object({
            field: invoiceFieldSchema,
            answer: z.string().trim().min(1).max(5_000),
          })
          .strict(),
      )
      .min(1)
      .max(INVOICE_FIELDS.length),
  })
  .strict()
  .superRefine((value, context) => {
    if (JSON.stringify(value).length > 100_000) {
      context.addIssue({
        code: "custom",
        message: "clarificationContext exceeds 100,000 characters",
      });
    }

    const missingFields = new Set(value.missingFields);
    if (missingFields.size !== value.missingFields.length) {
      context.addIssue({
        code: "custom",
        path: ["missingFields"],
        message: "missingFields must be unique",
      });
    }

    const answeredFields = new Set<InvoiceField>();
    for (const [index, answer] of value.answers.entries()) {
      if (!missingFields.has(answer.field)) {
        context.addIssue({
          code: "custom",
          path: ["answers", index, "field"],
          message: "answer field must be present in missingFields",
        });
      }
      if (answeredFields.has(answer.field)) {
        context.addIssue({
          code: "custom",
          path: ["answers", index, "field"],
          message: "answers must contain at most one answer per field",
        });
      }
      answeredFields.add(answer.field);
    }

    for (const field of missingFields) {
      if (value.partialInvoice[field] !== null) {
        context.addIssue({
          code: "custom",
          path: ["partialInvoice", field],
          message: "a missing field must be null in partialInvoice",
        });
      }
    }

    const assessedFields = new Set<InvoiceField>();
    for (const [index, assessment] of value.fieldAssessments.entries()) {
      if (assessedFields.has(assessment.field)) {
        context.addIssue({
          code: "custom",
          path: ["fieldAssessments", index, "field"],
          message: "fieldAssessments must contain at most one assessment per field",
        });
      }
      assessedFields.add(assessment.field);
      if (value.partialInvoice[assessment.field] === null) {
        context.addIssue({
          code: "custom",
          path: ["fieldAssessments", index, "field"],
          message: "fieldAssessments may reference only established partialInvoice fields",
        });
      }
    }
  });

export const analyzeInvoiceInputSchema = z
  .object({
    inputRevisionId: inputRevisionIdSchema,
    text: z
      .string()
      .min(1)
      .max(100_000)
      .refine((value) => value.trim().length > 0)
      .nullable()
      .optional(),
    attachmentId: z.string().regex(/^[a-f0-9]{64}$/).nullable().optional(),
    mediaType: supportedMediaTypeSchema.nullable().optional(),
    supplementalText: z
      .string()
      .min(1)
      .max(20_000)
      .refine((value) => value.trim().length > 0)
      .nullable()
      .optional(),
    clarificationContext: clarificationContextSchema.nullable().optional(),
  })
  .strict()
  .superRefine((value, context) => {
    const hasText = typeof value.text === "string" && value.text.length > 0;
    const hasAttachment = typeof value.attachmentId === "string";
    const hasSupplementalText =
      typeof value.supplementalText === "string" &&
      value.supplementalText.length > 0;

    if (hasText === hasAttachment) {
      context.addIssue({
        code: "custom",
        message: "Exactly one of text or attachmentId is required",
      });
    }
    if (hasAttachment && !value.mediaType) {
      context.addIssue({
        code: "custom",
        path: ["mediaType"],
        message: "mediaType is required with attachmentId",
      });
    }
    if (!hasAttachment && value.mediaType) {
      context.addIssue({
        code: "custom",
        path: ["mediaType"],
        message: "mediaType is only valid with attachmentId",
      });
    }
    if (hasSupplementalText && !hasAttachment) {
      context.addIssue({
        code: "custom",
        path: ["supplementalText"],
        message: "supplementalText is only valid with attachmentId",
      });
    }
  });

const baseResultSchema = z.object({
  schemaVersion: z.literal("1"),
  inputRevisionId: z.string(),
  invalidFields: z
    .array(invoiceFieldSchema)
    .max(INVOICE_FIELDS.length)
    .optional(),
});

export const analyzeInvoiceResultSchema = z.discriminatedUnion("status", [
  baseResultSchema
    .extend({
      status: z.literal("analysis_complete"),
      invoice: invoiceDataSchema,
      fieldAssessments: z.array(fieldAssessmentSchema),
      blockingAmbiguities: z.array(z.string()).length(0),
    })
    .strict(),
  baseResultSchema
    .extend({
      status: z.literal("needs_clarification"),
      partialInvoice: invoiceDataSchema,
      missingFields: z.array(invoiceFieldSchema),
      questions: z.array(clarificationQuestionSchema),
      fieldAssessments: z.array(fieldAssessmentSchema),
      blockingAmbiguities: z.array(z.string()),
    })
    .strict(),
  baseResultSchema
    .extend({
      status: z.literal("not_invoice"),
      reason: z.string().trim().min(1),
      evidence: z.array(evidenceItemSchema).max(4),
    })
    .strict(),
]);

export type InvoiceField = z.infer<typeof invoiceFieldSchema>;
export type InvoiceData = z.infer<typeof invoiceDataSchema>;
export type AnalyzeInvoiceInput = z.infer<typeof analyzeInvoiceInputSchema>;
export type AnalyzeInvoiceResult = z.infer<typeof analyzeInvoiceResultSchema>;

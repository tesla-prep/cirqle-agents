import { z } from "zod";

export const PAYMENT_LINK_FIELDS = ["product", "amount", "currency"] as const;
const paymentLinkFieldSchema = z.enum(PAYMENT_LINK_FIELDS);
const evidenceText = z.string().trim().min(1).max(500).nullable();

const paymentLinkInterpretationSchema = z
  .object({
    productEvidence: evidenceText,
    amountEvidence: evidenceText,
    currencyEvidence: evidenceText,
    currency: z
      .string()
      .trim()
      .regex(/^[A-Z]{3}$/)
      .nullable(),
    ambiguousFields: z
      .array(paymentLinkFieldSchema)
      .max(PAYMENT_LINK_FIELDS.length)
      .refine(fields => new Set(fields).size === fields.length),
  })
  .strict()
  .superRefine((interpretation, context) => {
    if (
      (interpretation.currency === null) !==
      (interpretation.currencyEvidence === null)
    ) {
      context.addIssue({
        code: "custom",
        path: ["currency"],
        message: "Currency and its evidence must be supplied together.",
      });
    }
    const evidenceByField = {
      product: interpretation.productEvidence,
      amount: interpretation.amountEvidence,
      currency: interpretation.currencyEvidence,
    };
    for (const field of interpretation.ambiguousFields) {
      if (evidenceByField[field] !== null) {
        context.addIssue({
          code: "custom",
          path: ["ambiguousFields"],
          message: "An ambiguous field cannot also contain evidence.",
        });
      }
    }
  });

export const paymentLinkAgentOutputSchema = z
  .object({
    kind: z.enum(["conversation", "payment_link"]),
    message: z.string().trim().min(1).max(1_000).nullable(),
    productEvidence: evidenceText,
    amountEvidence: evidenceText,
    currencyEvidence: evidenceText,
    currency: z
      .string()
      .trim()
      .regex(/^[A-Z]{3}$/)
      .nullable(),
    ambiguousFields: z
      .array(paymentLinkFieldSchema)
      .max(PAYMENT_LINK_FIELDS.length)
      .refine(fields => new Set(fields).size === fields.length),
  })
  .strict();

export const paymentLinkAgentDecisionSchema =
  paymentLinkAgentOutputSchema.superRefine((decision, context) => {
    if (decision.kind === "conversation") {
      if (decision.message === null) {
        context.addIssue({
          code: "custom",
          path: ["message"],
          message: "Conversation decisions must contain a message.",
        });
      }
      if (
        decision.productEvidence !== null ||
        decision.amountEvidence !== null ||
        decision.currencyEvidence !== null ||
        decision.currency !== null ||
        decision.ambiguousFields.length > 0
      ) {
        context.addIssue({
          code: "custom",
          path: ["kind"],
          message: "Conversation decisions cannot contain payment evidence.",
        });
      }
      return;
    }

    if (decision.message !== null) {
      context.addIssue({
        code: "custom",
        path: ["message"],
        message: "Payment-link decisions cannot contain a chat message.",
      });
    }
    const interpretation = paymentLinkInterpretationSchema.safeParse({
      productEvidence: decision.productEvidence,
      amountEvidence: decision.amountEvidence,
      currencyEvidence: decision.currencyEvidence,
      currency: decision.currency,
      ambiguousFields: decision.ambiguousFields,
    });
    if (!interpretation.success) {
      for (const issue of interpretation.error.issues) {
        context.addIssue({
          code: "custom",
          path: issue.path,
          message: issue.message,
        });
      }
    }
  });

export type PaymentLinkInterpretation = z.infer<
  typeof paymentLinkInterpretationSchema
>;
export type PaymentLinkAgentDecision =
  | { kind: "conversation"; message: string }
  | ({ kind: "payment_link" } & PaymentLinkInterpretation);
export type PaymentLinkField = z.infer<typeof paymentLinkFieldSchema>;
export type CurrencyExponents = Readonly<Record<string, number>>;

export interface PaymentLinkDraft {
  firstMessageId: number;
  sourceMessageIds: number[];
  product?: string;
  amountEvidence?: string;
  currency?: string;
}

const paymentLinkDetailsSchema = z
  .object({
    product: z.string().trim().min(1).max(200),
    amountDecimal: z.string().regex(/^\d+(?:\.\d+)?$/),
    amountMinor: z.number().int().positive(),
    currency: z.string().regex(/^[A-Z]{3}$/),
  })
  .strict();

type PaymentLinkDetails = z.infer<typeof paymentLinkDetailsSchema>;

export const paymentLinkCommandSchema = z
  .object({
    operationId: z.string().trim().min(1).max(255),
    idempotencyKey: z.string().trim().min(1).max(255),
    details: paymentLinkDetailsSchema,
  })
  .strict();

export type PaymentLinkCommand = z.infer<typeof paymentLinkCommandSchema>;

export const paymentLinkReceiptSchema = z
  .object({
    operationId: z.string().trim().min(1).max(255),
    paymentLinkId: z.string().trim().min(1).max(255),
    priceId: z.string().trim().min(1).max(255),
    productId: z.string().trim().min(1).max(255),
    url: z.url(),
    product: z.string().trim().min(1).max(200),
    amountDecimal: z.string().regex(/^\d+(?:\.\d+)?$/),
    amountMinor: z.number().int().positive(),
    currency: z.string().regex(/^[A-Z]{3}$/),
  })
  .strict();

const paymentLinkFailureReasonSchema = z.enum([
  "authentication",
  "invalid_request",
  "operator_required",
  "rate_limited",
  "unavailable",
  "unverified",
]);
export type PaymentLinkFailureReason = z.infer<
  typeof paymentLinkFailureReasonSchema
>;

export const paymentLinkCreationOutcomeSchema = z.discriminatedUnion(
  "status",
  [
    z
      .object({
        status: z.literal("created"),
        receipt: paymentLinkReceiptSchema,
      })
      .strict(),
    z
      .object({
        status: z.literal("failed"),
        reason: paymentLinkFailureReasonSchema,
      })
      .strict(),
    z
      .object({
        status: z.literal("unknown"),
        reason: z.literal("unverified"),
      })
      .strict(),
  ],
);

export type PaymentLinkCreationOutcome = z.infer<
  typeof paymentLinkCreationOutcomeSchema
>;

export const paymentLinkTurnResultSchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("conversation"),
      message: z.string().trim().min(1).max(1_000),
    })
    .strict(),
  z
    .object({
      status: z.literal("clarification"),
      message: z.string().trim().min(1).max(1000),
    })
    .strict(),
  z
    .object({
      status: z.literal("created"),
      receipt: paymentLinkReceiptSchema,
    })
    .strict(),
  z
    .object({
      status: z.literal("failed"),
      reason: paymentLinkFailureReasonSchema,
      operationId: z.string().trim().min(1).max(255).optional(),
    })
    .strict()
    .superRefine((failure, context) => {
      if (
        failure.reason === "operator_required" &&
        failure.operationId === undefined
      ) {
        context.addIssue({
          code: "custom",
          path: ["operationId"],
          message: "Operator-required failures must identify the operation.",
        });
      }
    }),
]);

export type PaymentLinkTurnResult = z.infer<
  typeof paymentLinkTurnResultSchema
>;

export type PaymentLinkResolution =
  | {
      kind: "conversation";
      message: string;
    }
  | {
      kind: "clarification";
      draft: PaymentLinkDraft;
      message: string;
    }
  | {
      kind: "complete";
      draft: PaymentLinkDraft;
      details: PaymentLinkDetails;
    };

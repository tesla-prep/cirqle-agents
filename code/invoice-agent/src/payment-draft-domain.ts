import { z } from "zod";

import type { InvoiceData, InvoiceField } from "./invoice-domain.js";

export const paymentDraftProviderSchema = z.enum(["revolut", "mercury", "wise"]);
export type PaymentDraftProvider = z.infer<typeof paymentDraftProviderSchema>;
export const paymentDraftProviders = paymentDraftProviderSchema.options;

const paymentDraftProviderAliases: Readonly<
  Record<PaymentDraftProvider, ReadonlySet<string>>
> = {
  revolut: new Set(["revolut", "револют", "революте", "ревалют", "ревалюте"]),
  mercury: new Set(["mercury", "меркури", "меркурий", "меркурии"]),
  wise: new Set(["wise", "вайз", "вайзе", "вайс", "вайсе", "уайз", "уайзе"]),
};

export function paymentDraftProviderFromText(
  text: string,
): PaymentDraftProvider | undefined {
  const words = new Set(
    text.normalize("NFKC").toLocaleLowerCase("ru-RU").match(/[\p{L}\p{N}]+/gu) ?? [],
  );
  const providers = paymentDraftProviders.filter((provider) =>
    [...paymentDraftProviderAliases[provider]].some((alias) => words.has(alias)),
  );
  return providers.length === 1 ? providers[0] : undefined;
}

export const paymentDraftToolNames = {
  revolut: "create_revolut_invoice_payment_draft",
  mercury: "create_mercury_invoice_payment_draft",
  wise: "create_wise_invoice_payment_draft",
} as const satisfies Readonly<Record<PaymentDraftProvider, string>>;

const paymentDraftErrorCodes = [
  "invalid_params",
  "idempotency_conflict",
  "draft_creation_in_progress",
  "rate_limited",
  "revolut_source_account_not_found",
  "revolut_source_account_ambiguous",
  "revolut_counterparty_ambiguous",
  "revolut_payment_method_not_found",
  "revolut_payment_method_ambiguous",
  "revolut_counterparty_details_required",
  "revolut_counterparty_creation_in_progress",
  "revolut_counterparty_outcome_unknown",
  "revolut_counterparty_verification_failed",
  "revolut_transfer_reason_required",
  "revolut_transfer_reason_invalid",
  "revolut_draft_outcome_unknown",
  "revolut_auth_unavailable",
  "revolut_provider_error",
  "revolut_draft_verification_failed",
  "mercury_source_account_not_found",
  "mercury_source_account_ambiguous",
  "mercury_recipient_not_found",
  "mercury_recipient_ambiguous",
  "mercury_recipient_details_required",
  "mercury_draft_outcome_unknown",
  "mercury_auth_unavailable",
  "mercury_provider_error",
  "mercury_draft_verification_failed",
  "wise_profile_not_found",
  "wise_source_balance_not_found",
  "wise_source_balance_ambiguous",
  "wise_corridor_not_allowed",
  "wise_recipient_ambiguous",
  "wise_recipient_details_required",
  "wise_recipient_outcome_unknown",
  "wise_quote_invalid",
  "wise_quote_fee_exceeded",
  "wise_draft_outcome_unknown",
  "wise_auth_unavailable",
  "wise_provider_error",
  "wise_draft_verification_failed",
] as const;

const baseDraftResultSchema = z
  .object({
    schemaVersion: z.literal("1"),
    inputRevisionId: z.string().min(1).max(200),
    status: z.literal("draft_created"),
    draftId: z.string().trim().min(1),
    idempotentReplay: z.boolean(),
  })
  .strict();

export const paymentDraftResultSchema = z.discriminatedUnion("provider", [
  baseDraftResultSchema.extend({ provider: z.literal("revolut") }).strict(),
  baseDraftResultSchema.extend({ provider: z.literal("mercury") }).strict(),
  baseDraftResultSchema.extend({ provider: z.literal("wise") }).strict(),
]);

export const paymentDraftErrorEnvelopeSchema = z
  .object({
    error: z.enum(paymentDraftErrorCodes),
    message: z.string(),
    details: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

const transferReasonOptionSchema = z
  .object({
    code: z.string().trim().min(1).max(100),
    description: z.string().trim().min(1).max(1_000),
  })
  .strict();

const transferReasonOptionsSchema = z
  .array(transferReasonOptionSchema)
  .min(1)
  .max(100)
  .superRefine((options, context) => {
    if (new Set(options.map((option) => option.code)).size !== options.length) {
      context.addIssue({ code: "custom", message: "Transfer reason codes must be unique." });
    }
  });

export type PaymentDraftResult = z.infer<typeof paymentDraftResultSchema>;
export type PaymentDraftErrorCode = z.infer<typeof paymentDraftErrorEnvelopeSchema>["error"];
export type TransferReasonOption = z.infer<typeof transferReasonOptionSchema>;

export class PaymentDraftToolError extends Error {
  constructor(
    readonly provider: PaymentDraftProvider,
    readonly code: PaymentDraftErrorCode,
    readonly details?: Readonly<Record<string, unknown>>,
  ) {
    super(`${provider} payment-draft tool failed: ${code}.`);
    this.name = "PaymentDraftToolError";
  }
}

const providerFieldToInvoiceField = {
  bankCountry: "bankCountry",
  bank_country: "bankCountry",
  country: "bankCountry",
  iban: "iban",
  IBAN: "iban",
  bic: "bicSwift",
  bicSwift: "bicSwift",
  bic_swift: "bicSwift",
  swift: "bicSwift",
  swiftCode: "bicSwift",
  accountNumber: "accountNumber",
  account_no: "accountNumber",
  account_number: "accountNumber",
  routingCode: "routingCode",
  sortCode: "routingCode",
  sort_code: "routingCode",
  routingNumber: "routingCode",
  routing_number: "routingCode",
  routing_code: "routingCode",
  abartn: "routingCode",
  recipientEmail: "paymentRecipientEmail",
  paymentRecipientEmail: "paymentRecipientEmail",
  email: "paymentRecipientEmail",
  accountType: "paymentRecipientAccountType",
  "details.accountType": "paymentRecipientAccountType",
  "address.firstLine": "paymentRecipientAddressLine1",
  "details.address.firstLine": "paymentRecipientAddressLine1",
  "address.city": "paymentRecipientAddressCity",
  "details.address.city": "paymentRecipientAddressCity",
  "address.state": "paymentRecipientAddressState",
  "details.address.state": "paymentRecipientAddressState",
  "address.postCode": "paymentRecipientAddressPostCode",
  "details.address.postCode": "paymentRecipientAddressPostCode",
  "address.country": "paymentRecipientAddressCountry",
  "details.address.country": "paymentRecipientAddressCountry",
} as const satisfies Readonly<Record<string, InvoiceField>>;

export interface BankingClarification {
  fields: InvoiceField[];
  questions: Array<{ field: InvoiceField; question: string }>;
}

function stringArray(value: unknown): string[] | undefined {
  const parsed = z.array(z.string()).safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

function bankingQuestion(
  field: InvoiceField,
  availableOptions: Readonly<Record<string, unknown>> | undefined,
  providerNames: string[],
): string {
  const prompt: Record<InvoiceField, string> = {
    supplierName: "Provide the supplier name.",
    supplierAddress: "Provide the supplier address.",
    supplierTaxId: "Provide the supplier tax number.",
    supplierRegistrationId: "Provide the supplier registration number.",
    paymentRecipientName: "Provide the payment recipient name.",
    paymentRecipientEmail: "Provide the payment recipient email.",
    paymentRecipientAccountType: "Provide the recipient account type.",
    paymentRecipientAddressLine1: "Provide the recipient street and building number.",
    paymentRecipientAddressCity: "Provide the recipient city.",
    paymentRecipientAddressState: "Provide the recipient state or region.",
    paymentRecipientAddressPostCode: "Provide the recipient post code.",
    paymentRecipientAddressCountry: "Provide the two-letter ISO country code of the recipient address.",
    invoiceNumber: "Provide the invoice number.",
    invoiceDate: "Provide the invoice date.",
    amount: "Provide the payment amount.",
    currency: "Provide the payment currency.",
    dueDate: "Provide the due date.",
    paymentReference: "Provide the payment reference.",
    paymentPurpose: "Provide the payment purpose.",
    iban: "Provide the recipient IBAN.",
    bicSwift: "Provide the BIC/SWIFT of the recipient bank.",
    accountNumber: "Provide the recipient bank account number.",
    routingCode: "Provide the routing code of the recipient bank.",
    bankName: "Provide the recipient bank name.",
    bankCountry: "Provide the two-letter ISO country code of the recipient bank.",
  };
  const options = unique(providerNames.flatMap((name) => stringArray(availableOptions?.[name]) ?? []));
  return options.length > 0
    ? `${prompt[field]} Allowed values: ${options.join(", ")}.`
    : prompt[field];
}

export function parseBankingClarification(
  details: Readonly<Record<string, unknown>> | undefined,
): BankingClarification | undefined {
  if (!details) return undefined;
  const requested = unique([
    ...(stringArray(details.missingFields) ?? []),
    ...(stringArray(details.invalidFields) ?? []),
  ]);
  if (requested.length === 0) return undefined;
  const mapped = requested.map(
    (field) => providerFieldToInvoiceField[field as keyof typeof providerFieldToInvoiceField],
  );
  if (mapped.some((field) => field === undefined)) return undefined;
  const availableOptions = z.record(z.string(), z.unknown()).safeParse(details.availableOptions);
  const fields = unique(mapped as InvoiceField[]);
  return {
    fields,
    questions: fields.map((field) => ({
      field,
      question: bankingQuestion(
        field,
        availableOptions.success ? availableOptions.data : undefined,
        requested.filter(
          (providerField) =>
            providerFieldToInvoiceField[
              providerField as keyof typeof providerFieldToInvoiceField
            ] === field,
        ),
      ),
    })),
  };
}

export function parseTransferReasonOptions(
  details: Readonly<Record<string, unknown>> | undefined,
): TransferReasonOption[] | undefined {
  const parsed = transferReasonOptionsSchema.safeParse(details?.options);
  return parsed.success ? parsed.data : undefined;
}

export function createPaymentDraftInput(options: {
  provider: PaymentDraftProvider;
  inputRevisionId: string;
  invoice: InvoiceData;
  transferReasonCode?: string;
}): Record<string, unknown> {
  return {
    inputRevisionId: options.inputRevisionId,
    invoice: options.invoice,
    ...(options.provider === "revolut" && options.transferReasonCode
      ? { transferReasonCode: options.transferReasonCode }
      : {}),
  };
}

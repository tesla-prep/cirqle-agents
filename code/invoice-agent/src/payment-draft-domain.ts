import { z } from "zod";

import type { InvoiceField } from "./invoice-domain.js";

export const paymentDraftProviderSchema = z.enum(["revolut", "mercury", "wise"]);
export type PaymentDraftProvider = z.infer<typeof paymentDraftProviderSchema>;

export const paymentRecipientTypeSchema = z.enum(["personal", "business"]);
export type PaymentRecipientType = z.infer<typeof paymentRecipientTypeSchema>;

export const paymentRailSchema = z.string().trim().min(1).max(100);
export type PaymentRail = z.infer<typeof paymentRailSchema>;

const providerFieldNameSchema = z.string().trim().min(1).max(200)
  .refine(
    (name) => [...name].every(character => {
      const codePoint = character.codePointAt(0) ?? 0;
      return codePoint > 0x1f && codePoint !== 0x7f;
    }),
    "Provider field paths may not contain control characters.",
  )
  .refine((name) => !name.split(".").some(
    (part) => ["__proto__", "prototype", "constructor"].includes(part),
  ), "Provider field paths may not contain prototype properties.");

export const providerFieldEntriesSchema = z
  .array(z.object({
    name: providerFieldNameSchema,
    value: z.string().trim().min(1).max(10_000),
  }).strict())
  .max(50)
  .superRefine((entries, context) => {
    if (new Set(entries.map(({ name }) => name)).size !== entries.length) {
      context.addIssue({
        code: "custom",
        message: "Each provider field may appear only once.",
      });
    }
  });

export const providerFieldValuesSchema = z.record(
  providerFieldNameSchema,
  z.string().trim().min(1).max(10_000),
).superRefine((values, context) => {
  if (Object.keys(values).length > 50) {
    context.addIssue({ code: "custom", message: "At most 50 provider fields are allowed." });
  }
});
export type ProviderFieldValues = z.infer<typeof providerFieldValuesSchema>;

export const paymentDraftToolNames = {
  revolut: "create_revolut_invoice_payment_draft",
  mercury: "create_mercury_invoice_payment_draft",
  wise: "create_wise_invoice_payment_draft",
} as const satisfies Readonly<Record<PaymentDraftProvider, string>>;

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
export type PaymentDraftErrorCode =
  | "invalid_params"
  | "saved_recipient_not_found"
  | "saved_recipient_account_mismatch"
  | "idempotency_conflict"
  | "draft_creation_in_progress"
  | "rate_limited"
  | "revolut_source_account_not_found"
  | "revolut_source_account_ambiguous"
  | "revolut_counterparty_ambiguous"
  | "revolut_payment_method_not_found"
  | "revolut_payment_method_ambiguous"
  | "revolut_counterparty_details_required"
  | "revolut_counterparty_creation_in_progress"
  | "revolut_counterparty_outcome_unknown"
  | "revolut_counterparty_verification_failed"
  | "revolut_transfer_reason_required"
  | "revolut_transfer_reason_invalid"
  | "revolut_draft_outcome_unknown"
  | "revolut_auth_unavailable"
  | "revolut_provider_error"
  | "revolut_draft_verification_failed"
  | "mercury_source_account_not_found"
  | "mercury_source_account_ambiguous"
  | "mercury_recipient_not_found"
  | "mercury_recipient_ambiguous"
  | "mercury_recipient_details_required"
  | "mercury_draft_outcome_unknown"
  | "mercury_auth_unavailable"
  | "mercury_provider_error"
  | "mercury_draft_verification_failed"
  | "wise_profile_not_found"
  | "wise_source_balance_not_found"
  | "wise_source_balance_ambiguous"
  | "wise_corridor_not_allowed"
  | "wise_recipient_ambiguous"
  | "wise_recipient_details_required"
  | "wise_transfer_details_required"
  | "wise_recipient_outcome_unknown"
  | "wise_quote_invalid"
  | "wise_quote_fee_exceeded"
  | "wise_draft_outcome_unknown"
  | "wise_auth_unavailable"
  | "wise_provider_error"
  | "wise_draft_verification_failed";
export type TransferReasonOption = z.infer<typeof transferReasonOptionSchema>;

export class PaymentDraftToolError extends Error {
  constructor(
    readonly provider: PaymentDraftProvider,
    readonly code: PaymentDraftErrorCode,
    readonly safeMessage: string,
    readonly details?: Readonly<Record<string, unknown>>,
  ) {
    super(`${provider} payment-draft tool failed: ${code}.`);
    this.name = "PaymentDraftToolError";
  }
}

const providerFieldToInvoiceField = {
  profile_type: "recipientType",
  legalType: "recipientType",
  "details.legalType": "recipientType",
  route: "paymentRail",
  company_name: "paymentRecipientName",
  first_name: "paymentRecipientFirstName",
  last_name: "paymentRecipientLastName",
  paymentRecipientAddressLine1: "paymentRecipientAddressLine1",
  paymentRecipientAddressCity: "paymentRecipientAddressCity",
  paymentRecipientAddressState: "paymentRecipientAddressState",
  paymentRecipientAddressPostCode: "paymentRecipientAddressPostCode",
  paymentRecipientAddressCountry: "paymentRecipientAddressCountry",
  bankCountry: "bankCountry",
  bank_country: "bankCountry",
  country: "bankCountry",
  iban: "iban",
  IBAN: "iban",
  "details.iban": "iban",
  bic: "bicSwift",
  bicSwift: "bicSwift",
  bic_swift: "bicSwift",
  swift: "bicSwift",
  swiftCode: "bicSwift",
  "details.bic": "bicSwift",
  "details.swiftCode": "bicSwift",
  accountNumber: "accountNumber",
  "details.accountNumber": "accountNumber",
  account_no: "accountNumber",
  account_number: "accountNumber",
  routingCode: "routingCode",
  sortCode: "routingCode",
  sort_code: "routingCode",
  routingNumber: "routingCode",
  routing_number: "routingCode",
  routing_code: "routingCode",
  abartn: "routingCode",
  "details.abartn": "routingCode",
  "details.routingNumber": "routingCode",
  "details.sortCode": "routingCode",
  recipientEmail: "paymentRecipientEmail",
  paymentRecipientEmail: "paymentRecipientEmail",
  email: "paymentRecipientEmail",
  accountType: "paymentRecipientAccountType",
  account_type: "paymentRecipientAccountType",
  electronicAccountType: "paymentRecipientAccountType",
  "details.accountType": "paymentRecipientAccountType",
  "address.firstLine": "paymentRecipientAddressLine1",
  "address.street_line1": "paymentRecipientAddressLine1",
  "details.address.firstLine": "paymentRecipientAddressLine1",
  "address.city": "paymentRecipientAddressCity",
  "details.address.city": "paymentRecipientAddressCity",
  "address.state": "paymentRecipientAddressState",
  "address.region": "paymentRecipientAddressState",
  "details.address.state": "paymentRecipientAddressState",
  "address.postCode": "paymentRecipientAddressPostCode",
  "address.postcode": "paymentRecipientAddressPostCode",
  "details.address.postCode": "paymentRecipientAddressPostCode",
  "address.country": "paymentRecipientAddressCountry",
  "details.address.country": "paymentRecipientAddressCountry",
} as const satisfies Readonly<Record<string, InvoiceField | "recipientType" | "paymentRail">>;

export interface BankingClarification {
  missingFields: string[];
  invalidFields: string[];
  availableOptions: Record<string, string[]>;
}

function stringArray(value: unknown): string[] | undefined {
  const parsed = z.array(z.string()).safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

export function parseBankingClarification(
  details: Readonly<Record<string, unknown>> | undefined,
): BankingClarification | undefined {
  if (!details) return undefined;
  const requestedMissing = unique(stringArray(details.missingFields) ?? []);
  const requestedInvalid = unique(stringArray(details.invalidFields) ?? []);
  if (requestedMissing.length === 0 && requestedInvalid.length === 0) return undefined;
  const availableOptions = z.record(z.string(), z.unknown()).safeParse(details.availableOptions);
  const mappedField = (field: string): string =>
    providerFieldToInvoiceField[
      field as keyof typeof providerFieldToInvoiceField
    ] ?? field;
  const mappedFields = (providerFields: string[]) =>
    unique(providerFields.map(mappedField));
  const mappedOptions: Record<string, string[]> = {};
  if (availableOptions.success) {
    for (const [providerField, values] of Object.entries(availableOptions.data)) {
      const parsedValues = stringArray(values);
      if (parsedValues?.length) {
        const field = mappedField(providerField);
        mappedOptions[field] = unique([
          ...(mappedOptions[field] ?? []),
          ...parsedValues,
        ]);
      }
    }
  }
  return {
    missingFields: mappedFields(requestedMissing),
    invalidFields: mappedFields(requestedInvalid),
    availableOptions: mappedOptions,
  };
}

export function parseTransferReasonOptions(
  details: Readonly<Record<string, unknown>> | undefined,
): TransferReasonOption[] | undefined {
  const parsed = transferReasonOptionsSchema.safeParse(details?.options);
  return parsed.success ? parsed.data : undefined;
}

import { z } from "zod";

import {
  INVOICE_FIELDS,
  invoiceDataSchema,
  invoiceFieldSchema,
  type InvoiceData,
  type InvoiceField,
} from "./invoice-domain.js";
import {
  parseBankingClarification,
  parseTransferReasonOptions,
  paymentRailSchema,
  paymentRecipientTypeSchema,
  paymentDraftProviderSchema,
  providerFieldEntriesSchema,
  providerFieldValuesSchema,
  PaymentDraftToolError,
  type PaymentDraftProvider,
} from "./payment-draft-domain.js";
import type { InvoiceWorkerClient } from "./invoice/worker-client.js";
import type { InvoiceSourceContent } from "./invoice/worker-client.js";
import type { InvoiceSourceIdentity } from "./invoice/source-identity.js";
import type {
  DeliveryId,
  InputRevisionId,
  RunId,
  SnapshotId,
} from "./invoice/identifiers.js";
import type { DraftOperatorReason } from "./invoice/workflow-contracts.js";
import type {
  InvoicePaymentDraft,
  InvoicePaymentDraftGateway,
} from "./payment-providers/gateway.js";
import {
  distinctSavedRecipients,
  savedRecipientView,
  type DraftRecipientSummary,
  type SavedPaymentRecipientView,
} from "./payment-providers/saved-recipients.js";

const REQUIRED_DRAFT_FIELDS = [
  "paymentRecipientName",
  "amount",
  "currency",
  "paymentReference",
] as const satisfies readonly InvoiceField[];
const MAX_GENERATED_PAYMENT_REFERENCE_CHARACTERS = 100;
const RECONCILIATION_DELAYS_MS = [1_000, 3_000] as const;
const RECONCILIATION_ATTEMPT_TIMEOUT_MS = 20_000;

const invoiceFieldEntriesSchema = z
  .array(z.object({
    field: invoiceFieldSchema,
    value: z.string().trim().min(1).max(10_000),
  }).strict())
  .max(INVOICE_FIELDS.length)
  .superRefine((entries, context) => {
    if (new Set(entries.map(({ field }) => field)).size !== entries.length) {
      context.addIssue({
        code: "custom",
        message: "Each invoice field may appear only once.",
      });
    }
  });

const savedRecipientIdSchema = z.string().trim().min(1).max(500);

export const providerInvoiceDraftToolInputSchema = z
  .object({
    sourceText: z.string().trim().min(1).max(100_000).nullish(),
    invoiceFields: invoiceFieldEntriesSchema.nullish(),
    recipientType: paymentRecipientTypeSchema.nullish(),
    paymentRail: paymentRailSchema.nullish(),
    providerFields: providerFieldEntriesSchema.nullish(),
    savedRecipientId: savedRecipientIdSchema.nullish(),
    confirmNewRecipient: z.boolean().nullish(),
  })
  .strict();

export const savedRecipientsToolInputSchema = z
  .object({
    provider: paymentDraftProviderSchema,
    currency: z.string().trim().regex(/^[A-Z]{3}$/),
  })
  .strict();

export const revolutInvoiceDraftToolInputSchema = providerInvoiceDraftToolInputSchema
  .extend({
    transferReasonCode: z.string().trim().min(1).max(100).nullish(),
  })
  .strict();

export const mercuryInvoiceDraftToolInputSchema = providerInvoiceDraftToolInputSchema
  .extend({
    paymentRail: z.enum(["ach", "domesticWire", "internationalWire"]).nullish(),
  })
  .strict();

const createInvoiceDraftToolInputSchema = z
  .object({
    provider: paymentDraftProviderSchema,
    sourceText: z.string().trim().min(1).max(100_000).optional(),
    invoiceFields: invoiceDataSchema.partial().optional(),
    recipientType: paymentRecipientTypeSchema.optional(),
    paymentRail: paymentRailSchema.optional(),
    providerFields: providerFieldValuesSchema.optional(),
    transferReasonCode: z.string().trim().min(1).max(100).optional(),
    savedRecipientId: savedRecipientIdSchema.optional(),
    confirmNewRecipient: z.boolean().optional(),
  })
  .strict();

export type CreateInvoiceDraftToolInput = z.infer<
  typeof createInvoiceDraftToolInputSchema
>;

export type CreateInvoiceDraftToolResult =
  | {
      status: "needs_information";
      invoice: InvoiceData;
      missingFields: string[];
      invalidFields: string[];
      questions: string[];
      providerErrorCode?: string;
      providerMessage?: string;
      providerOptions?: {
        fieldValues?: Record<string, string[]>;
        transferReasons?: Array<{ code: string; description: string }>;
      };
    }
  | {
      status: "draft_created";
      provider: PaymentDraftProvider;
      draftId: string;
      idempotentReplay: boolean;
      deliveryId: DeliveryId;
      recipient: DraftRecipientSummary;
    }
  | { status: "not_invoice"; reason: string }
  | { status: "source_required"; reason: string }
  | { status: "source_unavailable"; reason: string }
  | {
      status: "reconciliation_pending";
      provider: PaymentDraftProvider;
      reason: string;
    }
  | {
      status: "operator_required";
      provider: PaymentDraftProvider;
      reason: DraftOperatorReason;
      deliveryId?: DeliveryId;
    };

export type SavedRecipientsToolResult =
  | { status: "listed"; provider: PaymentDraftProvider; recipients: SavedPaymentRecipientView[] }
  | { status: "unavailable"; provider: PaymentDraftProvider; reason: string };

export interface InvoiceDraftReference {
  runId: RunId;
  snapshotId: SnapshotId;
  inputRevisionId: InputRevisionId;
}

interface InvoiceDraftToolDependencies {
  invoiceApi: Pick<
    InvoiceWorkerClient,
    | "loadSource"
    | "createTextSource"
    | "recordRunState"
    | "saveDraftCreated"
    | "saveDraftOperatorRequired"
  >;
  paymentDrafts: InvoicePaymentDraftGateway;
  wait?: (milliseconds: number) => Promise<void>;
}

function invoiceFromFields(
  fields: CreateInvoiceDraftToolInput["invoiceFields"],
): InvoiceData {
  const empty = Object.fromEntries(
    INVOICE_FIELDS.map((field) => [field, null]),
  );
  const merged = invoiceDataSchema.parse({ ...empty, ...(fields ?? {}) });
  if (merged.paymentReference) return merged;
  const generatedReference = merged.invoiceNumber ??
    merged.paymentPurpose ??
    (merged.invoiceDate ? `Invoice ${merged.invoiceDate}` : "Invoice payment");
  return {
    ...merged,
    paymentReference: generatedReference.slice(
      0,
      MAX_GENERATED_PAYMENT_REFERENCE_CHARACTERS,
    ),
  };
}

function missingRequiredFields(invoice: InvoiceData): InvoiceField[] {
  return REQUIRED_DRAFT_FIELDS.filter((field) => invoice[field] === null);
}

function operatorReason(error: PaymentDraftToolError): DraftOperatorReason {
  if (error.code.endsWith("_auth_unavailable")) return "auth";
  if (error.code === "idempotency_conflict") return "idempotency";
  if (
    error.code === "draft_creation_in_progress" ||
    error.code === "revolut_counterparty_creation_in_progress"
  ) return "in_progress";
  if (error.code.endsWith("_outcome_unknown")) return "unknown_outcome";
  if (error.code.endsWith("_verification_failed")) return "verification";
  return "provider";
}

function isRecoverableProviderError(error: PaymentDraftToolError): boolean {
  return (
    error.code === "invalid_params" ||
    error.code === "rate_limited" ||
    error.code === "mercury_recipient_not_found" ||
    error.code.endsWith("_details_required") ||
    error.code === "revolut_transfer_reason_required" ||
    error.code === "revolut_transfer_reason_invalid" ||
    error.code === "saved_recipient_not_found" ||
    error.code === "saved_recipient_account_mismatch"
  );
}

function isReconciliationCandidate(error: unknown): boolean {
  if (error instanceof PaymentDraftToolError) {
    return (
      error.code === "draft_creation_in_progress" ||
      error.code === "revolut_counterparty_creation_in_progress" ||
      error.code.endsWith("_outcome_unknown") ||
      error.code.endsWith("_verification_failed")
    );
  }
  return false;
}

function providerClarification(error: PaymentDraftToolError): {
  missingFields: string[];
  invalidFields: string[];
  providerOptions?: Extract<
    CreateInvoiceDraftToolResult,
    { status: "needs_information" }
  >["providerOptions"];
} {
  const banking = parseBankingClarification(error.details);
  if (banking) {
    return {
      missingFields: banking.missingFields,
      invalidFields: banking.invalidFields,
      ...(Object.keys(banking.availableOptions).length > 0
        ? { providerOptions: { fieldValues: banking.availableOptions } }
        : {}),
    };
  }
  const reasons = parseTransferReasonOptions(error.details);
  if (reasons) {
    return {
      missingFields: error.code === "revolut_transfer_reason_required"
        ? ["transferReasonCode"]
        : [],
      invalidFields: error.code === "revolut_transfer_reason_invalid"
        ? ["transferReasonCode"]
        : [],
      providerOptions: { transferReasons: reasons },
    };
  }
  return { missingFields: [], invalidFields: [] };
}

export class InvoiceDraftToolService {
  private readonly wait: (milliseconds: number) => Promise<void>;

  constructor(private readonly dependencies: InvoiceDraftToolDependencies) {
    this.wait = dependencies.wait ?? (async (milliseconds) => {
      await new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
    });
  }

  async openTextSource(
    identity: InvoiceSourceIdentity,
    text: string,
  ): Promise<InvoiceDraftReference | undefined> {
    const source = await this.dependencies.invoiceApi.createTextSource(
      identity,
      text,
    );
    return source.status === "busy"
      ? undefined
      : {
          runId: source.runId,
          snapshotId: source.snapshotId,
          inputRevisionId: source.inputRevisionId,
        };
  }

  async loadSource(
    reference: InvoiceDraftReference,
  ): Promise<InvoiceSourceContent> {
    return await this.dependencies.invoiceApi.loadSource(reference);
  }

  async listSavedRecipients(
    provider: PaymentDraftProvider,
    currency: string,
  ): Promise<SavedRecipientsToolResult> {
    try {
      const saved = await this.dependencies.paymentDrafts.listSavedRecipients(provider, currency);
      return { status: "listed", provider, recipients: distinctSavedRecipients(saved).map(savedRecipientView) };
    } catch (error) {
      return {
        status: "unavailable",
        provider,
        reason: error instanceof PaymentDraftToolError
          ? error.safeMessage
          : `Saved ${provider} recipients could not be read`,
      };
    }
  }

  async create(
    reference: InvoiceDraftReference,
    rawInput: CreateInvoiceDraftToolInput,
  ): Promise<CreateInvoiceDraftToolResult> {
    const input = createInvoiceDraftToolInputSchema.parse(rawInput);
    const invoice = invoiceFromFields(input.invoiceFields);
    const missingFields: string[] = [
      ...missingRequiredFields(invoice),
      ...(!input.recipientType
        ? ["recipientType"]
        : []),
      ...(input.provider === "mercury" && !input.paymentRail
        ? ["paymentRail"]
        : []),
    ];
    if (missingFields.length > 0) {
      return {
        status: "needs_information",
        invoice,
        missingFields,
        invalidFields: [],
        questions: [],
        ...(input.provider === "mercury" && !input.paymentRail
          ? {
              providerOptions: {
                fieldValues: {
                  paymentRail: ["ach", "domesticWire", "internationalWire"],
                },
              },
            }
          : {}),
      };
    }

    await this.recordState(reference, "creating_draft");
    try {
      const result = await this.createWithReconciliation({
        provider: input.provider,
        inputRevisionId: reference.inputRevisionId,
        invoice,
        recipientType: input.recipientType!,
        ...(input.paymentRail ? { paymentRail: input.paymentRail } : {}),
        ...(input.providerFields ? { providerFields: input.providerFields } : {}),
        ...(input.transferReasonCode
          ? { transferReasonCode: input.transferReasonCode }
          : {}),
        ...(input.savedRecipientId ? { savedRecipientId: input.savedRecipientId } : {}),
        ...(input.confirmNewRecipient ? { confirmNewRecipient: true } : {}),
      });
      const saved = await this.dependencies.invoiceApi.saveDraftCreated({
        ...reference,
        result: result.draft,
      });
      return {
        status: "draft_created",
        provider: result.draft.provider,
        draftId: result.draft.draftId,
        idempotentReplay: result.draft.idempotentReplay,
        deliveryId: saved.deliveryId,
        recipient: result.recipient,
      };
    } catch (error) {
      if (
        error instanceof PaymentDraftToolError &&
        isRecoverableProviderError(error)
      ) {
        await this.recordState(reference, "analyzing");
        const clarification = providerClarification(error);
        return {
          status: "needs_information",
          invoice,
          missingFields: clarification.missingFields,
          invalidFields: clarification.invalidFields,
          questions: [],
          providerErrorCode: error.code,
          providerMessage: error.safeMessage,
          ...(clarification.providerOptions
            ? { providerOptions: clarification.providerOptions }
            : {}),
        };
      }
      if (isReconciliationCandidate(error)) {
        await this.recordState(reference, "analyzing");
        return {
          status: "reconciliation_pending",
          provider: input.provider,
          reason:
            "The bank has not yet returned a draft that can be verified. The same operation can be retried safely later.",
        };
      }

      const reason = error instanceof PaymentDraftToolError
        ? operatorReason(error)
        : "unknown_outcome";
      return await this.persistOperatorOutcome(
        reference,
        input.provider,
        reason,
      );
    }
  }

  private async createWithReconciliation(
    input: Parameters<InvoicePaymentDraftGateway["createInvoicePaymentDraft"]>[0],
  ): Promise<InvoicePaymentDraft> {
    let reconciliationAttempt = 0;
    while (true) {
      try {
        return await this.dependencies.paymentDrafts.createInvoicePaymentDraft({
          ...input,
          ...(reconciliationAttempt > 0
            ? { signal: AbortSignal.timeout(RECONCILIATION_ATTEMPT_TIMEOUT_MS) }
            : {}),
        });
      } catch (error) {
        const delay = RECONCILIATION_DELAYS_MS[reconciliationAttempt];
        if (!isReconciliationCandidate(error) || delay === undefined) {
          throw error;
        }
        reconciliationAttempt += 1;
        await this.wait(delay);
      }
    }
  }

  private async recordState(
    reference: InvoiceDraftReference,
    state: "analyzing" | "creating_draft",
  ): Promise<void> {
    await this.dependencies.invoiceApi.recordRunState({
      ...reference,
      state,
    });
  }

  private async persistOperatorOutcome(
    reference: InvoiceDraftReference,
    provider: PaymentDraftProvider,
    reason: DraftOperatorReason,
  ): Promise<Extract<CreateInvoiceDraftToolResult, { status: "operator_required" }>> {
    try {
      const saved = await this.dependencies.invoiceApi.saveDraftOperatorRequired({
        ...reference,
        provider,
        reason,
      });
      return {
        status: "operator_required",
        provider,
        reason,
        ...(saved.deliveryId ? { deliveryId: saved.deliveryId } : {}),
      };
    } catch {
      return { status: "operator_required", provider, reason };
    }
  }
}

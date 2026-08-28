import { z } from "zod";

import {
  invoiceDataSchema,
  invoiceFieldSchema,
  type AnalyzeInvoiceResult,
  type InvoiceData,
  type InvoiceField,
} from "./invoice-domain.js";
import type { InvoiceAnalysisMcpConnection } from "./mcp-clients.js";
import {
  parseBankingClarification,
  parseTransferReasonOptions,
  paymentDraftProviderSchema,
  PaymentDraftToolError,
  type PaymentDraftProvider,
} from "./payment-draft-domain.js";
import type { InvoiceWorkerClient } from "./invoice/worker-client.js";
import type { InvoiceSourceIdentity } from "./invoice/source-identity.js";
import type {
  DeliveryId,
  InputRevisionId,
  RunId,
  SnapshotId,
} from "./invoice/identifiers.js";
import type { DraftOperatorReason } from "./invoice/workflow-contracts.js";
import type { InvoicePaymentDraftGateway } from "./payment-providers/gateway.js";

const REQUIRED_DRAFT_FIELDS = [
  "supplierName",
  "paymentRecipientName",
  "amount",
  "currency",
  "paymentReference",
] as const satisfies readonly InvoiceField[];
const RECONCILIATION_DELAYS_MS = [1_000, 3_000] as const;
const RECONCILIATION_ATTEMPT_TIMEOUT_MS = 20_000;

const invoiceOverrideEntriesSchema = z
  .array(z.object({
    field: invoiceFieldSchema,
    value: z.string().trim().min(1).max(10_000),
  }).strict())
  .max(25)
  .superRefine((entries, context) => {
    if (new Set(entries.map(({ field }) => field)).size !== entries.length) {
      context.addIssue({
        code: "custom",
        message: "Each invoice override field may appear only once.",
      });
    }
  });

export const providerInvoiceDraftToolInputSchema = z
  .object({
    sourceText: z.string().trim().min(1).max(100_000).nullish(),
    invoiceOverrides: invoiceOverrideEntriesSchema.nullish(),
  })
  .strict();

export const revolutInvoiceDraftToolInputSchema = providerInvoiceDraftToolInputSchema
  .extend({
    transferReasonCode: z.string().trim().min(1).max(100).nullish(),
  })
  .strict();

const createInvoiceDraftToolInputSchema = z
  .object({
    provider: paymentDraftProviderSchema,
    sourceText: z.string().trim().min(1).max(100_000).optional(),
    invoiceOverrides: invoiceDataSchema.partial().optional(),
    transferReasonCode: z.string().trim().min(1).max(100).optional(),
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
        fieldValues?: Partial<Record<InvoiceField, string[]>>;
        transferReasons?: Array<{ code: string; description: string }>;
      };
    }
  | {
      status: "draft_created";
      provider: PaymentDraftProvider;
      draftId: string;
      idempotentReplay: boolean;
      deliveryId: DeliveryId;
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

export interface InvoiceDraftReference {
  runId: RunId;
  snapshotId: SnapshotId;
  inputRevisionId: InputRevisionId;
}

interface InvoiceDraftToolDependencies {
  invoiceApi: Pick<
    InvoiceWorkerClient,
    | "loadAnalysisCache"
    | "cacheAnalysisResult"
    | "createTextSource"
    | "recordRunState"
    | "saveDraftCreated"
    | "saveDraftOperatorRequired"
  >;
  analysis: Pick<InvoiceAnalysisMcpConnection, "analyzeInvoice">;
  paymentDrafts: InvoicePaymentDraftGateway;
  wait?: (milliseconds: number) => Promise<void>;
}

function mergeInvoice(
  analysis: AnalyzeInvoiceResult,
  overrides: CreateInvoiceDraftToolInput["invoiceOverrides"],
): InvoiceData | undefined {
  if (analysis.status === "not_invoice") return undefined;
  const invoice = analysis.status === "analysis_complete"
    ? analysis.invoice
    : analysis.partialInvoice;
  return invoiceDataSchema.parse({ ...invoice, ...(overrides ?? {}) });
}

function missingRequiredFields(invoice: InvoiceData): InvoiceField[] {
  return REQUIRED_DRAFT_FIELDS.filter((field) => invoice[field] === null);
}

function analyzerQuestions(
  analysis: AnalyzeInvoiceResult,
  invoice: InvoiceData,
): string[] {
  if (analysis.status !== "needs_clarification") return [];
  return analysis.questions
    .filter((question) => invoice[question.field] === null)
    .map((question) => question.question);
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
    error.code === "revolut_transfer_reason_invalid"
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

  async analyze(
    reference: InvoiceDraftReference,
  ): Promise<AnalyzeInvoiceResult> {
    const cached = await this.dependencies.invoiceApi.loadAnalysisCache(
      reference,
    );
    if (cached.status === "ready") return cached.result;
    await this.recordState(reference, "analyzing");
    const analysisInput = cached.input;
    if (analysisInput.inputRevisionId !== reference.inputRevisionId) {
      throw new Error("Invoice analysis input revision does not match the run.");
    }
    const result = await this.dependencies.analysis.analyzeInvoice(analysisInput);
    if (result.inputRevisionId !== reference.inputRevisionId) {
      throw new Error("Invoice analysis result revision does not match the run.");
    }
    await this.dependencies.invoiceApi.cacheAnalysisResult({
      ...reference,
      result,
    });
    return result;
  }

  async create(
    reference: InvoiceDraftReference,
    analysis: AnalyzeInvoiceResult,
    rawInput: CreateInvoiceDraftToolInput,
  ): Promise<CreateInvoiceDraftToolResult> {
    const input = createInvoiceDraftToolInputSchema.parse(rawInput);
    if (analysis.inputRevisionId !== reference.inputRevisionId) {
      throw new Error("Invoice analysis revision does not match the run.");
    }
    if (analysis.status === "not_invoice") {
      return { status: "not_invoice", reason: analysis.reason };
    }

    const invoice = mergeInvoice(analysis, input.invoiceOverrides);
    if (!invoice) {
      throw new Error("Invoice analysis unexpectedly returned no invoice data.");
    }
    const missingFields = missingRequiredFields(invoice);
    if (missingFields.length > 0) {
      return {
        status: "needs_information",
        invoice,
        missingFields,
        invalidFields: (analysis.invalidFields ?? []).filter((field) =>
          invoice[field] !== null
        ),
        questions: analyzerQuestions(analysis, invoice),
      };
    }

    await this.recordState(reference, "creating_draft");
    try {
      const result = await this.createWithReconciliation({
        provider: input.provider,
        inputRevisionId: reference.inputRevisionId,
        invoice,
        ...(input.transferReasonCode
          ? { transferReasonCode: input.transferReasonCode }
          : {}),
      });
      const saved = await this.dependencies.invoiceApi.saveDraftCreated({
        ...reference,
        result,
      });
      return {
        status: "draft_created",
        provider: result.provider,
        draftId: result.draftId,
        idempotentReplay: result.idempotentReplay,
        deliveryId: saved.deliveryId,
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
  ) {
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

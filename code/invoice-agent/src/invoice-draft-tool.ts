import { z } from "zod";

import {
  invoiceDataSchema,
  type AnalyzeInvoiceResult,
  type InvoiceData,
  type InvoiceField,
} from "./invoice-domain.js";
import {
  McpIntegrationError,
  type InvoiceMcpConnections,
} from "./mcp-clients.js";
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

const REQUIRED_DRAFT_FIELDS = [
  "supplierName",
  "paymentRecipientName",
  "amount",
  "currency",
  "paymentReference",
] as const satisfies readonly InvoiceField[];

export const createInvoiceDraftToolInputSchema = z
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
      questions: string[];
      providerErrorCode?: string;
      providerMessage?: string;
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
    | "loadAnalysisInput"
    | "createTextSource"
    | "recordRunState"
    | "saveDraftCreated"
    | "saveDraftOperatorRequired"
  >;
  mcp: Pick<InvoiceMcpConnections, "analyzeInvoice" | "createInvoicePaymentDraft">;
}

function mergeInvoice(
  analysis: AnalyzeInvoiceResult,
  overrides: CreateInvoiceDraftToolInput["invoiceOverrides"],
): InvoiceData | undefined {
  if (analysis.status === "not_invoice") return undefined;
  const invoice = analysis.status === "analysis_complete"
    ? analysis.invoice
    : analysis.partialInvoice;
  return invoiceDataSchema.parse({ ...invoice, ...overrides });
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
    error.code.endsWith("_details_required") ||
    error.code === "revolut_transfer_reason_required" ||
    error.code === "revolut_transfer_reason_invalid"
  );
}

function providerQuestions(error: PaymentDraftToolError): {
  missingFields: string[];
  questions: string[];
} {
  const banking = parseBankingClarification(error.details);
  if (banking) {
    return {
      missingFields: banking.fields,
      questions: banking.questions.map((question) => question.question),
    };
  }
  const reasons = parseTransferReasonOptions(error.details);
  if (reasons) {
    return {
      missingFields: ["transferReasonCode"],
      questions: [
        `Choose a transfer reason: ${reasons
          .map((reason) => `${reason.code} (${reason.description})`)
          .join(", ")}.`,
      ],
    };
  }
  return { missingFields: [], questions: [] };
}

export class InvoiceDraftToolService {
  constructor(private readonly dependencies: InvoiceDraftToolDependencies) {}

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
    await this.recordState(reference, "analyzing");
    const analysisInput = await this.dependencies.invoiceApi.loadAnalysisInput(
      reference,
    );
    if (analysisInput.inputRevisionId !== reference.inputRevisionId) {
      throw new Error("Invoice analysis input revision does not match the run.");
    }
    return await this.dependencies.mcp.analyzeInvoice(analysisInput);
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
        questions: analyzerQuestions(analysis, invoice),
      };
    }

    await this.recordState(reference, "creating_draft");
    try {
      const result = await this.dependencies.mcp.createInvoicePaymentDraft({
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
        const clarification = providerQuestions(error);
        return {
          status: "needs_information",
          invoice,
          missingFields: clarification.missingFields,
          questions: clarification.questions,
          providerErrorCode: error.code,
          providerMessage: error.safeMessage,
        };
      }

      const reason = error instanceof PaymentDraftToolError
        ? operatorReason(error)
        : error instanceof McpIntegrationError && error.code === "auth"
          ? "auth"
          : error instanceof McpIntegrationError && error.code === "invalid_output"
            ? "invalid_output"
            : "unknown_outcome";
      return await this.persistOperatorOutcome(
        reference,
        input.provider,
        reason,
      );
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

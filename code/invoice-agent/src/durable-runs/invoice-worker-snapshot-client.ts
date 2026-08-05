import type { SnapshotClientConfiguration } from "../config.js";
import type {
  AnalyzeInvoiceInput,
  AnalyzeInvoiceResult,
  InvoiceData,
  InvoiceField,
} from "../invoice-domain.js";
import {
  revolutDraftResultSchema,
  type RevolutDraftResult,
  type TransferReasonOption,
} from "../revolut-draft-domain.js";
import type {
  ApprovalValidationActivityResult,
  InvoiceAnalysisActivityResult,
  InvoiceWorkflowStatus,
  RevolutDraftActivityResult,
} from "../temporal/invoice-workflow-contracts.js";
import type {
  ApprovalId,
  DeliveryId,
  InputRevisionId,
  RunId,
  SnapshotId,
} from "./identifiers.js";
import {
  analysisActivityResponseSchema,
  analysisInputResponseSchema,
  approvalValidationResponseSchema,
  approvedDraftInputSchema,
  deliveryReservationSchema,
  draftClarificationResponseSchema,
  draftCreatedResponseSchema,
  draftOperatorResponseSchema,
  emptyResponseSchema,
  finalizeResponseSchema,
  prepareReviewResponseSchema,
  type DeliveryReservation,
} from "./snapshot-contracts.js";
import { SnapshotHttpClient } from "./snapshot-http-client.js";

export class InvoiceWorkerSnapshotClient extends SnapshotHttpClient {
  constructor(configuration: SnapshotClientConfiguration) {
    super(configuration);
  }

  async preflight(): Promise<void> {
    await this.request(
      "v1/durable-runs/preflight",
      { method: "GET" },
      emptyResponseSchema,
    );
  }

  async recordRunState(status: InvoiceWorkflowStatus): Promise<void> {
    await this.jsonRequest(
      `v1/durable-runs/${encodeURIComponent(status.runId)}/state`,
      "PUT",
      status,
      emptyResponseSchema,
    );
  }

  async loadAnalysisInput(options: {
    runId: RunId;
    snapshotId: SnapshotId;
    inputRevisionId: InputRevisionId;
  }): Promise<AnalyzeInvoiceInput> {
    return await this.jsonRequest(
      `v1/durable-runs/${encodeURIComponent(options.runId)}/invoice/analysis-input:load`,
      "POST",
      options,
      analysisInputResponseSchema,
    );
  }

  async saveAnalysisResult(options: {
    runId: RunId;
    snapshotId: SnapshotId;
    inputRevisionId: InputRevisionId;
    result: AnalyzeInvoiceResult;
  }): Promise<InvoiceAnalysisActivityResult> {
    return await this.jsonRequest(
      `v1/durable-runs/${encodeURIComponent(options.runId)}/invoice/analysis-results`,
      "POST",
      options,
      analysisActivityResponseSchema,
    );
  }

  async prepareReview(options: {
    runId: RunId;
    snapshotId: SnapshotId;
    inputRevisionId: InputRevisionId;
  }): Promise<{ deliveryId: DeliveryId }> {
    return await this.jsonRequest(
      `v1/durable-runs/${encodeURIComponent(options.runId)}/invoice/review:prepare`,
      "POST",
      options,
      prepareReviewResponseSchema,
    );
  }

  async validateApproval(options: {
    runId: RunId;
    snapshotId: SnapshotId;
    inputRevisionId: InputRevisionId;
    approvalId: ApprovalId;
  }): Promise<ApprovalValidationActivityResult> {
    const validation = await this.jsonRequest(
      `v1/durable-runs/${encodeURIComponent(options.runId)}/invoice/approvals:validate`,
      "POST",
      options,
      approvalValidationResponseSchema,
    );
    if (validation.status === "valid") {
      return validation;
    }
    return validation.deliveryId
      ? {
          status: "rejected",
          reason: validation.reason,
          deliveryId: validation.deliveryId,
        }
      : { status: "rejected", reason: validation.reason };
  }

  async loadApprovedDraftInput(options: {
    runId: RunId;
    snapshotId: SnapshotId;
    inputRevisionId: InputRevisionId;
    approvalId: ApprovalId;
  }): Promise<{ invoice: InvoiceData; transferReasonCode?: string }> {
    const draftInput = await this.jsonRequest(
      `v1/durable-runs/${encodeURIComponent(options.runId)}/invoice/draft-input:load`,
      "POST",
      options,
      approvedDraftInputSchema,
    );
    return {
      invoice: draftInput.invoice,
      ...(draftInput.transferReasonCode
        ? { transferReasonCode: draftInput.transferReasonCode }
        : {}),
    };
  }

  async saveDraftCreated(options: {
    runId: RunId;
    snapshotId: SnapshotId;
    inputRevisionId: InputRevisionId;
    result: RevolutDraftResult;
  }): Promise<Extract<RevolutDraftActivityResult, { status: "draft_created" }>> {
    const saved = await this.jsonRequest(
      `v1/durable-runs/${encodeURIComponent(options.runId)}/invoice/draft-receipts`,
      "POST",
      { ...options, result: revolutDraftResultSchema.parse(options.result) },
      draftCreatedResponseSchema,
    );
    return { status: "draft_created", ...saved };
  }

  async saveDraftClarification(options: {
    runId: RunId;
    snapshotId: SnapshotId;
    inputRevisionId: InputRevisionId;
    kind: "banking" | "transfer_reason";
    fields?: InvoiceField[];
    questions?: Array<{ field: InvoiceField; question: string }>;
    transferReasonOptions?: TransferReasonOption[];
  }): Promise<Extract<RevolutDraftActivityResult, { status: "needs_clarification" }>> {
    const saved = await this.jsonRequest(
      `v1/durable-runs/${encodeURIComponent(options.runId)}/invoice/draft-clarifications`,
      "POST",
      options,
      draftClarificationResponseSchema,
    );
    return {
      status: "needs_clarification",
      ...saved,
      resumeAfterClarification:
        options.kind === "banking" ? "analysis" : "approval",
    };
  }

  async saveDraftOperatorRequired(options: {
    runId: RunId;
    snapshotId: SnapshotId;
    inputRevisionId: InputRevisionId;
    reason: Extract<
      RevolutDraftActivityResult,
      { status: "operator_required" }
    >["reason"];
  }): Promise<Extract<RevolutDraftActivityResult, { status: "operator_required" }>> {
    const saved = await this.jsonRequest(
      `v1/durable-runs/${encodeURIComponent(options.runId)}/invoice/draft-operator-receipts`,
      "POST",
      options,
      draftOperatorResponseSchema,
    );
    return {
      status: "operator_required",
      reason: options.reason,
      receiptId: saved.receiptId,
      ...(saved.deliveryId ? { deliveryId: saved.deliveryId } : {}),
    };
  }

  async reserveDelivery(options: {
    runId: RunId;
    deliveryId: DeliveryId;
  }): Promise<DeliveryReservation> {
    return await this.jsonRequest(
      `v1/durable-runs/${encodeURIComponent(options.runId)}/deliveries/${encodeURIComponent(options.deliveryId)}:reserve`,
      "POST",
      options,
      deliveryReservationSchema,
    );
  }

  async confirmDelivery(options: {
    runId: RunId;
    deliveryId: DeliveryId;
    reservationToken: string;
    telegramMessageId: number;
  }): Promise<void> {
    await this.deliveryUpdate(options, "confirm");
  }

  async markDeliveryAmbiguous(options: {
    runId: RunId;
    deliveryId: DeliveryId;
    reservationToken: string;
  }): Promise<void> {
    await this.deliveryUpdate(options, "ambiguous");
  }

  async markDeliveryRejected(options: {
    runId: RunId;
    deliveryId: DeliveryId;
    reservationToken: string;
  }): Promise<void> {
    await this.deliveryUpdate(options, "rejected");
  }

  async finalizeRun(options: {
    runId: RunId;
    outcome: "cancelled" | "completed" | "not_invoice" | "operator_required" | "failed";
  }): Promise<{ deliveryId?: DeliveryId }> {
    const finalized = await this.jsonRequest(
      `v1/durable-runs/${encodeURIComponent(options.runId)}:finalize`,
      "POST",
      options,
      finalizeResponseSchema,
    );
    return finalized.deliveryId ? { deliveryId: finalized.deliveryId } : {};
  }

  private async deliveryUpdate(
    options: {
      runId: RunId;
      deliveryId: DeliveryId;
      reservationToken: string;
      telegramMessageId?: number;
    },
    action: "confirm" | "ambiguous" | "rejected",
  ): Promise<void> {
    await this.jsonRequest(
      `v1/durable-runs/${encodeURIComponent(options.runId)}/deliveries/${encodeURIComponent(options.deliveryId)}:${action}`,
      "POST",
      options,
      emptyResponseSchema,
    );
  }
}

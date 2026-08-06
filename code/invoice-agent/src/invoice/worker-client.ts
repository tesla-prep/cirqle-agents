import type {
  AnalyzeInvoiceInput,
  AnalyzeInvoiceResult,
  InvoiceData,
  InvoiceField,
} from "../invoice-domain.js";
import {
  paymentDraftResultSchema,
  type PaymentDraftProvider,
  type PaymentDraftResult,
  type TransferReasonOption,
} from "../payment-draft-domain.js";
import type {
  ApprovalValidationActivityResult,
  DraftOperatorReason,
  InvoiceAnalysisActivityResult,
  InvoiceWorkflowStatus,
  PaymentDraftActivityResult,
} from "./workflow-contracts.js";
import type {
  ApprovalId,
  CommandId,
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
} from "./contracts.js";
import { InvoiceHttpClient } from "./http-client.js";

export class InvoiceWorkerClient extends InvoiceHttpClient {
  async preflight(): Promise<void> {
    await this.request(
      "v1/invoice/preflight",
      { method: "GET" },
      emptyResponseSchema,
    );
  }

  async recordRunState(status: InvoiceWorkflowStatus): Promise<void> {
    const { runId } = status;
    await this.jsonRequest(
      `v1/invoice/${encodeURIComponent(runId)}/state`,
      "PUT",
      {
        state: status.state,
        snapshotId: status.snapshotId,
        inputRevisionId: status.inputRevisionId,
      },
      emptyResponseSchema,
    );
  }

  async loadAnalysisInput(options: {
    runId: RunId;
    snapshotId: SnapshotId;
    inputRevisionId: InputRevisionId;
  }): Promise<AnalyzeInvoiceInput> {
    const { runId, ...body } = options;
    return await this.jsonRequest(
      `v1/invoice/${encodeURIComponent(runId)}/analysis-input:load`,
      "POST",
      body,
      analysisInputResponseSchema,
    );
  }

  async saveAnalysisResult(options: {
    runId: RunId;
    snapshotId: SnapshotId;
    inputRevisionId: InputRevisionId;
    result: AnalyzeInvoiceResult;
  }): Promise<InvoiceAnalysisActivityResult> {
    const { runId, ...body } = options;
    return await this.jsonRequest(
      `v1/invoice/${encodeURIComponent(runId)}/analysis-results`,
      "POST",
      body,
      analysisActivityResponseSchema,
    );
  }

  async prepareReview(options: {
    runId: RunId;
    snapshotId: SnapshotId;
    inputRevisionId: InputRevisionId;
  }): Promise<{ deliveryId: DeliveryId }> {
    const { runId, ...body } = options;
    return await this.jsonRequest(
      `v1/invoice/${encodeURIComponent(runId)}/review:prepare`,
      "POST",
      body,
      prepareReviewResponseSchema,
    );
  }

  async validateApproval(options: {
    runId: RunId;
    snapshotId: SnapshotId;
    inputRevisionId: InputRevisionId;
    commandId: CommandId;
    approvalId: ApprovalId;
    provider: PaymentDraftProvider;
  }): Promise<ApprovalValidationActivityResult> {
    const { runId, ...body } = options;
    const validation = await this.jsonRequest(
      `v1/invoice/${encodeURIComponent(runId)}/approvals:validate`,
      "POST",
      body,
      approvalValidationResponseSchema,
    );
    if (validation.status === "valid") {
      return validation;
    }
    return validation.deliveryId
      ? {
          status: "rejected",
          deliveryId: validation.deliveryId,
        }
      : { status: "rejected" };
  }

  async loadApprovedDraftInput(options: {
    runId: RunId;
    snapshotId: SnapshotId;
    inputRevisionId: InputRevisionId;
    commandId: CommandId;
    approvalId: ApprovalId;
    provider: PaymentDraftProvider;
  }): Promise<{
    invoice: InvoiceData;
    provider: PaymentDraftProvider;
    transferReasonCode?: string;
  }> {
    const { runId, ...body } = options;
    const draftInput = await this.jsonRequest(
      `v1/invoice/${encodeURIComponent(runId)}/draft-input:load`,
      "POST",
      body,
      approvedDraftInputSchema,
    );
    return {
      invoice: draftInput.invoice,
      provider: draftInput.provider,
      ...(draftInput.transferReasonCode
        ? { transferReasonCode: draftInput.transferReasonCode }
        : {}),
    };
  }

  async saveDraftCreated(options: {
    runId: RunId;
    snapshotId: SnapshotId;
    inputRevisionId: InputRevisionId;
    result: PaymentDraftResult;
  }): Promise<Extract<PaymentDraftActivityResult, { status: "draft_created" }>> {
    const { runId, result, ...body } = options;
    const saved = await this.jsonRequest(
      `v1/invoice/${encodeURIComponent(runId)}/draft-receipts`,
      "POST",
      { ...body, result: paymentDraftResultSchema.parse(result) },
      draftCreatedResponseSchema,
    );
    return { status: "draft_created", ...saved };
  }

  async saveDraftClarification(options: {
    runId: RunId;
    snapshotId: SnapshotId;
    inputRevisionId: InputRevisionId;
    provider: PaymentDraftProvider;
    kind: "banking" | "transfer_reason";
    fields?: InvoiceField[];
    questions?: Array<{ field: InvoiceField; question: string }>;
    transferReasonOptions?: TransferReasonOption[];
  }): Promise<Extract<PaymentDraftActivityResult, { status: "needs_clarification" }>> {
    const { runId, ...body } = options;
    const saved = await this.jsonRequest(
      `v1/invoice/${encodeURIComponent(runId)}/draft-clarifications`,
      "POST",
      body,
      draftClarificationResponseSchema,
    );
    return {
      status: "needs_clarification",
      ...saved,
      resumeAfterClarification:
        options.kind === "banking" ? "analysis" : "draft",
    };
  }

  async saveDraftOperatorRequired(options: {
    runId: RunId;
    snapshotId: SnapshotId;
    inputRevisionId: InputRevisionId;
    provider: PaymentDraftProvider;
    reason: DraftOperatorReason;
  }): Promise<Extract<PaymentDraftActivityResult, { status: "operator_required" }>> {
    const { runId, ...body } = options;
    const saved = await this.jsonRequest(
      `v1/invoice/${encodeURIComponent(runId)}/draft-operator-receipts`,
      "POST",
      body,
      draftOperatorResponseSchema,
    );
    return {
      status: "operator_required",
      ...(saved.deliveryId ? { deliveryId: saved.deliveryId } : {}),
    };
  }

  async reserveDelivery(options: {
    runId: RunId;
    deliveryId: DeliveryId;
  }): Promise<DeliveryReservation> {
    return await this.jsonRequest(
      `v1/invoice/${encodeURIComponent(options.runId)}/deliveries/${encodeURIComponent(options.deliveryId)}:reserve`,
      "POST",
      {},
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
    const { runId, ...body } = options;
    const finalized = await this.jsonRequest(
      `v1/invoice/${encodeURIComponent(runId)}:finalize`,
      "POST",
      body,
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
    const { runId, deliveryId, ...body } = options;
    await this.jsonRequest(
      `v1/invoice/${encodeURIComponent(runId)}/deliveries/${encodeURIComponent(deliveryId)}:${action}`,
      "POST",
      body,
      emptyResponseSchema,
    );
  }
}

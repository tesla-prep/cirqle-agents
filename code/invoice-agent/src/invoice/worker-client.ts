import type { AnalyzeInvoiceResult } from "../invoice-domain.js";
import {
  paymentDraftResultSchema,
  type PaymentDraftProvider,
  type PaymentDraftResult,
} from "../payment-draft-domain.js";
import {
  analysisCacheResponseSchema,
  cacheAnalysisResponseSchema,
  deliveryReservationSchema,
  draftCreatedResponseSchema,
  draftOperatorResponseSchema,
  emptyResponseSchema,
  finalizeResponseSchema,
  type DeliveryReservation,
} from "./contracts.js";
import { InvoiceIngressClient } from "./ingress-client.js";
import type {
  DeliveryId,
  InputRevisionId,
  RunId,
  SnapshotId,
} from "./identifiers.js";
import type {
  DraftOperatorReason,
  InvoiceRunState,
  PaymentDraftActivityResult,
} from "./workflow-contracts.js";

export class InvoiceWorkerClient extends InvoiceIngressClient {
  override async preflight(): Promise<void> {
    await this.request(
      "v1/invoice/preflight",
      { method: "GET" },
      emptyResponseSchema,
    );
  }

  async recordRunState(status: InvoiceRunState): Promise<void> {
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

  async loadAnalysisCache(options: {
    runId: RunId;
    snapshotId: SnapshotId;
    inputRevisionId: InputRevisionId;
  }) {
    const { runId, ...body } = options;
    return await this.jsonRequest(
      `v1/invoice/${encodeURIComponent(runId)}/analysis-cache/load`,
      "POST",
      body,
      analysisCacheResponseSchema,
    );
  }

  async cacheAnalysisResult(options: {
    runId: RunId;
    snapshotId: SnapshotId;
    inputRevisionId: InputRevisionId;
    result: AnalyzeInvoiceResult;
  }): Promise<void> {
    const { runId, ...body } = options;
    await this.jsonRequest(
      `v1/invoice/${encodeURIComponent(runId)}/analysis-cache`,
      "PUT",
      body,
      cacheAnalysisResponseSchema,
    );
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

  async saveDraftOperatorRequired(options: {
    runId: RunId;
    snapshotId: SnapshotId;
    inputRevisionId: InputRevisionId;
    provider: PaymentDraftProvider;
    reason: DraftOperatorReason;
  }): Promise<
    Extract<PaymentDraftActivityResult, { status: "operator_required" }>
  > {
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
    outcome:
      | "cancelled"
      | "completed"
      | "not_invoice"
      | "operator_required"
      | "failed";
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

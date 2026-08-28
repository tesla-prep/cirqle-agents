import {
  paymentDraftResultSchema,
  type PaymentDraftProvider,
  type PaymentDraftResult,
} from "../payment-draft-domain.js";
import {
  deliveryReservationSchema,
  draftCreatedResponseSchema,
  draftOperatorResponseSchema,
  emptyResponseSchema,
  finalizeResponseSchema,
  invoiceSourceResponseSchema,
  type DeliveryReservation,
  type InvoiceSourceMetadata,
} from "./contracts.js";
import { InvoiceIngressClient } from "./ingress-client.js";
import { InvoiceHttpError } from "./http-client.js";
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

const MAX_SOURCE_ATTACHMENT_BYTES = 10 * 1024 * 1024;

export type InvoiceSourceContent =
  | Extract<InvoiceSourceMetadata, { kind: "text" }>
  | (Extract<InvoiceSourceMetadata, { kind: "attachment" }> & {
      bytes: Buffer;
    });

async function boundedAttachment(response: Response, expectedBytes: number): Promise<Buffer> {
  if (!response.body || expectedBytes > MAX_SOURCE_ATTACHMENT_BYTES) {
    throw new InvoiceHttpError("contract");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let byteLength = 0;
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    byteLength += chunk.value.byteLength;
    if (byteLength > expectedBytes || byteLength > MAX_SOURCE_ATTACHMENT_BYTES) {
      await reader.cancel();
      throw new InvoiceHttpError("contract");
    }
    chunks.push(chunk.value);
  }
  if (byteLength !== expectedBytes) {
    throw new InvoiceHttpError("contract");
  }
  return Buffer.concat(chunks);
}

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

  async loadSource(options: {
    runId: RunId;
    snapshotId: SnapshotId;
    inputRevisionId: InputRevisionId;
  }): Promise<InvoiceSourceContent> {
    const { runId, ...body } = options;
    const metadata = await this.jsonRequest(
      `v1/invoice/${encodeURIComponent(runId)}/source:load`,
      "POST",
      body,
      invoiceSourceResponseSchema,
    );
    if (metadata.kind === "text") return metadata;
    const response = await this.rawRequest(
      `v1/invoice/${encodeURIComponent(runId)}/source-attachment:load`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
    );
    const contentType = response.headers.get("content-type")?.split(";", 1)[0];
    const contentLength = Number(response.headers.get("content-length"));
    if (contentType !== metadata.mediaType || contentLength !== metadata.byteLength) {
      await response.body?.cancel().catch(() => undefined);
      throw new InvoiceHttpError("contract");
    }
    return {
      ...metadata,
      bytes: await boundedAttachment(response, metadata.byteLength),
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

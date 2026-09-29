import { z } from "zod";

import type { OAuthServiceConfiguration } from "./config.js";
import {
  PAYMENT_REQUEST_STATES,
  type JeffSubmissionView,
  type PaymentRequestRevision,
  type PaymentRequestState,
  type PaymentRequestView,
} from "./domain.js";
import { OAuthHttpClient, ServiceHttpError } from "./oauth-http-client.js";

const jsonObject = z.record(z.string(), z.unknown());
const emptyResponseSchema = z.object({}).passthrough();
const invoiceAgentPreflightSchema = z.object({
  schemaVersion: z.literal("1"),
  enabled: z.boolean(),
}).strict();
const paymentRequestSchema = z
  .object({
    requestId: z.string(),
    sourceChannel: z.enum(["email", "telegram"]),
    sourceConversationReference: z.string(),
    batchReference: z.string().optional(),
    senderContact: z.object({
      email: z.email().optional(),
      replyTo: z.email().optional(),
    }).strict(),
    state: z.enum(PAYMENT_REQUEST_STATES),
    revision: z.number().int().positive(),
    missingItems: z.array(z.string()).max(50),
    submissionId: z.string().nullable(),
    reviewReference: z.string().nullable(),
    terminalOutcome: z.string().nullable(),
  })
  .strict();
const paymentRequestRevisionSchema = z
  .object({
    requestId: z.string(),
    revision: z.number().int().positive(),
    state: z.enum(PAYMENT_REQUEST_STATES),
    missingItems: z.array(z.string()).max(50),
    data: jsonObject,
  })
  .strict();
const resolvePaymentRequestSchema = z.object({
  created: z.boolean(),
  paymentRequest: paymentRequestSchema,
}).strict();
const listPaymentRequestsSchema = z.object({
  paymentRequests: z.array(paymentRequestSchema).max(100),
}).strict();
const appendPaymentRequestSchema = z.object({
  replayed: z.boolean(),
  paymentRequest: paymentRequestSchema,
}).strict();
const privateObjectSchema = z.object({
  privateObjectId: z.string(),
  mediaType: z.string(),
  byteLength: z.number().int().positive(),
  contentSha256: z.string(),
}).strict();
const privateObjectResponseSchema = z.object({
  replayed: z.boolean(),
  privateObject: privateObjectSchema,
}).strict();
const submissionSchema = z.object({
  submissionId: z.string(),
  paymentRequestId: z.string(),
  processorClientId: z.string(),
  state: z.string(),
  revision: z.number().int().positive(),
  terminalOutcome: z.string().nullable(),
}).strict();
const resolveSubmissionSchema = z.object({
  created: z.boolean(),
  duplicate: z.boolean(),
  submission: submissionSchema,
}).strict();
const enqueueSchema = z.object({
  replayed: z.boolean(),
  deliveryId: z.string(),
}).strict();
const outboxSchema = z.object({
  reservationToken: z.string().min(32),
  deliveries: z.array(z.object({
    deliveryId: z.string(),
    paymentRequestId: z.string().nullable(),
    submissionId: z.string().nullable(),
    sequence: z.number().int().positive().nullable(),
    category: z.enum(["status_event", "requester_notification", "finance_notification"]),
    purpose: z.string(),
    destinationReference: z.string(),
    payload: jsonObject,
    attempts: z.number().int().nonnegative(),
  }).strict()).max(50),
}).strict();
// A schedule occurrence carries paymentRequestId: null when it belongs to no
// single request, such as the daily digest. optional() rejects null, and the
// Zod failure surfaces as an opaque "unavailable" from the HTTP client.
const scheduleSchema = z.object({
  replayed: z.boolean(),
  occurrence: z.object({
    occurrenceId: z.string(),
    paymentRequestId: z.string().nullish(),
    kind: z.string(),
    dueAt: z.string(),
    businessCalendarKey: z.string(),
    payload: jsonObject,
    attempts: z.number().int().nonnegative(),
  }).passthrough(),
}).strict();
const claimedSchedulesSchema = z.object({
  reservationToken: z.string().min(32),
  occurrences: z.array(z.object({
    occurrenceId: z.string(),
    paymentRequestId: z.string().nullish(),
    kind: z.string(),
    dueAt: z.string(),
    businessCalendarKey: z.string(),
    payload: jsonObject,
    attempts: z.number().int().nonnegative(),
  }).passthrough()).max(50),
}).strict();
const jeffSubmissionSchema = z.object({
  schemaVersion: z.literal("1"),
  submissionId: z.string(),
  paymentRequestId: z.string(),
  revision: z.number().int().positive(),
  state: z.string(),
  nextAction: z.enum(["wait", "requester_clarification", "finance_review", "track_payment", "operator", "none"]),
  missingItems: z.array(z.string()).max(50),
  questions: z.array(z.object({ field: z.string(), question: z.string() }).strict()).max(50),
  providerOptions: z.array(z.string()).max(10),
  messages: z.array(z.string()).max(200),
  duplicate: z.boolean(),
  draft: z.object({
    provider: z.string(),
    draftReference: z.string(),
    status: z.enum(["drafted", "payment_sent", "missing"]),
  }).strict().optional(),
  selectedProvider: z.enum(["revolut", "mercury", "wise"]).nullable().optional(),
  operatorReason: z.string().min(1).max(100).optional(),
}).strict();

export type ClaimedOutbox = z.infer<typeof outboxSchema>;
export type ClaimedSchedules = z.infer<typeof claimedSchedulesSchema>;

export class GBrainInvoiceClient {
  readonly http: OAuthHttpClient;

  constructor(configuration: OAuthServiceConfiguration) {
    this.http = new OAuthHttpClient(configuration);
  }

  async preflight(): Promise<void> {
    await this.http.jsonRequest(
      "/v1/invoice/target-preflight",
      { method: "GET" },
      emptyResponseSchema,
    );
  }

  async savePrivateObject(input: {
    privateObjectId: string;
    idempotencyKey: string;
    readerClientId: string;
    mediaType: string;
    bytes: Buffer;
  }): Promise<void> {
    const response = await this.http.rawRequest("/v1/invoice/private-objects", {
      method: "POST",
      headers: {
        "content-type": input.mediaType,
        "x-invoice-private-object-id": input.privateObjectId,
        "x-idempotency-key": input.idempotencyKey,
        "x-invoice-reader-client-id": input.readerClientId,
      },
      body: new Blob([Uint8Array.from(input.bytes)], { type: input.mediaType }),
    });
    privateObjectResponseSchema.parse(await response.json());
  }

  async loadPrivateObject(privateObjectId: string, maxBytes = 100_000): Promise<Buffer> {
    const response = await this.http.rawRequest(
      `/v1/invoice/private-objects/${encodeURIComponent(privateObjectId)}/content`,
      { method: "GET" },
    );
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error("Private object exceeds the bounded read limit.");
    }
    if (!response.body) throw new Error("Private object has no response body.");
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new Error("Private object exceeds the bounded read limit.");
      }
      chunks.push(chunk.value);
    }
    const bytes = Buffer.concat(chunks);
    if (bytes.length === 0) {
      throw new Error("Private object has an invalid size.");
    }
    return bytes;
  }

  async findPrivateObject(privateObjectId: string): Promise<z.infer<typeof privateObjectSchema> | undefined> {
    try {
      return await this.http.jsonRequest(
        `/v1/invoice/private-objects/${encodeURIComponent(privateObjectId)}`,
        { method: "GET" },
        privateObjectSchema,
      );
    } catch (error) {
      if (error instanceof ServiceHttpError && error.code === "not_found") return undefined;
      throw error;
    }
  }

  async resolvePaymentRequest(input: {
    requestId: string;
    sourceRequestKey: string;
    sourceChannel: "email" | "telegram";
    sourceConversationReference: string;
    batchReference?: string;
    senderContact: { email?: string; replyTo?: string };
    state: PaymentRequestState;
    missingItems: readonly string[];
    idempotencyKey: string;
    revision: Record<string, unknown>;
  }): Promise<{ created: boolean; paymentRequest: PaymentRequestView }> {
    return await this.http.jsonRequest(
      "/v1/invoice/payment-requests:resolve",
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) },
      resolvePaymentRequestSchema,
    );
  }

  async getPaymentRequest(requestId: string): Promise<PaymentRequestView> {
    return await this.http.jsonRequest(
      `/v1/invoice/payment-requests/${encodeURIComponent(requestId)}`,
      { method: "GET" },
      paymentRequestSchema,
    );
  }

  async getPaymentRequestRevision(requestId: string): Promise<PaymentRequestRevision> {
    return await this.http.jsonRequest(
      `/v1/invoice/payment-requests/${encodeURIComponent(requestId)}/revision`,
      { method: "GET" },
      paymentRequestRevisionSchema,
    );
  }

  async listPaymentRequests(input: {
    sourceChannel?: "email" | "telegram";
    sourceConversationReference?: string;
    states?: readonly PaymentRequestState[];
    openOnly?: boolean;
    limit?: number;
  }): Promise<readonly PaymentRequestView[]> {
    const response = await this.http.jsonRequest(
      "/v1/invoice/payment-requests:list",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...input,
          states: input.states ? [...input.states] : undefined,
          openOnly: input.openOnly ?? true,
          limit: input.limit ?? 50,
        }),
      },
      listPaymentRequestsSchema,
    );
    return response.paymentRequests;
  }

  async appendPaymentRequest(input: {
    requestId: string;
    expectedRevision: number;
    idempotencyKey: string;
    actor: { kind: string; reference: string; channel?: string };
    state: PaymentRequestState;
    missingItems: readonly string[];
    revision: Record<string, unknown>;
    submissionId?: string | null;
    reviewReference?: string | null;
    terminalOutcome?: "completed" | "rejected" | "cancelled" | "operator_required" | null;
  }): Promise<PaymentRequestView> {
    const { requestId, ...body } = input;
    const response = await this.http.jsonRequest(
      `/v1/invoice/payment-requests/${encodeURIComponent(requestId)}/revisions`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        // requestId identifies the target in the path. GBrain's body schema is
        // strict, so repeating it here is rejected as invalid input.
        body: JSON.stringify(body),
      },
      appendPaymentRequestSchema,
    );
    return response.paymentRequest;
  }

  async resolveSubmission(input: {
    submissionId: string;
    callerRequestReference: string;
    paymentRequestReference: string;
    processorClientId: string;
    duplicateFingerprint: string;
    idempotencyKey: string;
    revision: Record<string, unknown>;
  }) {
    return await this.http.jsonRequest(
      "/v1/invoice/submissions:resolve",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...input, state: "received" }),
      },
      resolveSubmissionSchema,
    );
  }

  async registerStatusCallback(input: {
    processorClientId: string;
    callbackReference: string;
    signingKeyReference: string;
    enabled: boolean;
  }): Promise<void> {
    await this.http.jsonRequest(
      "/v1/invoice/status-callback",
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      },
      emptyResponseSchema,
    );
  }

  async enqueueNotification(input: {
    paymentRequestId: string;
    idempotencyKey: string;
    category: "requester_notification" | "finance_notification";
    purpose: string;
    destinationReference: string;
    payload: Record<string, unknown>;
    dueAt?: string;
  }): Promise<string> {
    const response = await this.http.jsonRequest(
      "/v1/invoice/notifications",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      },
      enqueueSchema,
    );
    return response.deliveryId;
  }

  async claimOutbox(categories?: ClaimedOutbox["deliveries"][number]["category"][]): Promise<ClaimedOutbox> {
    return await this.http.jsonRequest(
      "/v1/invoice/outbox:claim",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...(categories ? { categories } : {}), limit: 20 }),
      },
      outboxSchema,
    );
  }

  async settleOutbox(input: {
    deliveryId: string;
    reservationToken: string;
    outcome: "confirmed" | "rejected" | "ambiguous";
    retryAt?: string;
  }): Promise<void> {
    await this.http.jsonRequest(
      `/v1/invoice/outbox/${encodeURIComponent(input.deliveryId)}:settle`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          reservationToken: input.reservationToken,
          outcome: input.outcome,
          ...(input.retryAt ? { retryAt: input.retryAt } : {}),
        }),
      },
      emptyResponseSchema,
    );
  }

  async createSchedule(input: {
    occurrenceId: string;
    paymentRequestId?: string;
    idempotencyKey: string;
    kind: "first_reminder" | "second_reminder" | "stalled_escalation" | "daily_open_request_digest";
    dueAt: string;
    businessCalendarKey: string;
    payload: Record<string, unknown>;
  }): Promise<void> {
    await this.http.jsonRequest(
      "/v1/invoice/schedules",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      },
      scheduleSchema,
    );
  }

  async claimSchedules(): Promise<ClaimedSchedules> {
    return await this.http.jsonRequest(
      "/v1/invoice/schedules:claim",
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ limit: 20 }) },
      claimedSchedulesSchema,
    );
  }

  async settleSchedule(input: {
    occurrenceId: string;
    reservationToken: string;
    outcome: "completed" | "cancelled" | "rejected" | "ambiguous";
    retryAt?: string;
  }): Promise<void> {
    await this.http.jsonRequest(
      `/v1/invoice/schedules/${encodeURIComponent(input.occurrenceId)}:settle`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          reservationToken: input.reservationToken,
          outcome: input.outcome,
          ...(input.retryAt ? { retryAt: input.retryAt } : {}),
        }),
      },
      emptyResponseSchema,
    );
  }
}

export class InvoiceAgentClient {
  readonly http: OAuthHttpClient;

  constructor(configuration: OAuthServiceConfiguration) {
    this.http = new OAuthHttpClient(configuration);
  }

  async preflight(): Promise<void> {
    const result = await this.http.jsonRequest(
      "/v1/jeff/preflight",
      { method: "GET" },
      invoiceAgentPreflightSchema,
    );
    if (!result.enabled) throw new ServiceHttpError("unavailable");
  }

  async submit(submissionId: string, body: Record<string, unknown>): Promise<JeffSubmissionView> {
    return await this.command(submissionId, "submit", body);
  }

  async answer(submissionId: string, body: Record<string, unknown>): Promise<JeffSubmissionView> {
    return await this.command(submissionId, "answer", body);
  }

  async chooseProvider(submissionId: string, body: Record<string, unknown>): Promise<JeffSubmissionView> {
    return await this.command(submissionId, "choose-provider", body);
  }

  async cancel(submissionId: string, body: Record<string, unknown>): Promise<JeffSubmissionView> {
    return await this.command(submissionId, "cancel", body);
  }

  async status(submissionId: string): Promise<JeffSubmissionView> {
    return await this.http.jsonRequest(
      `/v1/jeff/submissions/${encodeURIComponent(submissionId)}:status`,
      { method: "GET" },
      jeffSubmissionSchema,
    );
  }

  private async command(
    submissionId: string,
    action: string,
    body: Record<string, unknown>,
  ): Promise<JeffSubmissionView> {
    return await this.http.jsonRequest(
      `/v1/jeff/submissions/${encodeURIComponent(submissionId)}:${action}`,
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
      jeffSubmissionSchema,
    );
  }
}

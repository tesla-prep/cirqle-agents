import { z } from "zod";

import type { InvoiceApiConfiguration } from "../config.js";
import { InvoiceHttpClient } from "../invoice/http-client.js";
import type { InvoiceRunOwner } from "../invoice/source-identity.js";
import { jeffSubmissionStateSchema } from "./contracts.js";

const jsonObject = z.record(z.string(), z.unknown());
const emptyObjectSchema = z.object({}).passthrough();
const submissionSchema = z
  .object({
    submissionId: z.string(),
    paymentRequestId: z.string(),
    processorClientId: z.string(),
    state: jeffSubmissionStateSchema,
    revision: z.number().int().positive(),
    terminalOutcome: z.string().nullable(),
  })
  .strict();
const submissionRevisionSchema = z
  .object({
    submissionId: z.string(),
    revision: z.number().int().positive(),
    state: jeffSubmissionStateSchema,
    data: jsonObject,
  })
  .strict();
const findSubmissionRevisionSchema = z.object({
  submissionRevision: submissionRevisionSchema.nullable(),
}).strict();
const projectionSchema = z
  .object({
    runId: z.string(),
    state: z.enum([
      "queued",
      "analyzing",
      "awaiting_clarification",
      "awaiting_provider",
      "creating_draft",
      "completed",
      "not_invoice",
      "cancelled",
      "operator_required",
      "failed",
    ]),
    inputRevisionId: z.string().nullable(),
    terminalOutcome: z.string().nullable(),
    missingItems: z.array(z.string()).max(50),
    questions: z
      .array(z.object({ field: z.string(), question: z.string() }).strict())
      .max(50),
    providerOptions: z.array(z.string()).max(10),
    messages: z
      .array(
        z
          .object({
            deliveryId: z.string(),
            purpose: z.string(),
            text: z.string(),
          })
          .strict(),
      )
      .max(200),
    draft: z
      .object({
        provider: z.string(),
        draftReference: z.string(),
        state: z.literal("drafted"),
      })
      .strict()
      .optional(),
  })
  .strict();
const mutationSchema = z
  .object({
    replayed: z.boolean(),
    submission: submissionSchema.optional(),
  })
  .passthrough();
const trackedDraftSchema = z
  .object({ replayed: z.boolean() })
  .passthrough();
const eventSchema = z
  .object({
    replayed: z.boolean(),
    sequence: z.number().int().positive(),
    deliveryId: z.string(),
  })
  .strict();

export type JeffStoredSubmission = z.infer<typeof submissionSchema>;
export type LegacyInvoiceProjection = z.infer<typeof projectionSchema>;

export class JeffGBrainClient extends InvoiceHttpClient {
  constructor(
    configuration: InvoiceApiConfiguration,
    readonly processorClientId: string,
  ) {
    super(configuration);
  }

  async preflight(): Promise<void> {
    await this.request(
      "v1/invoice/target-preflight",
      { method: "GET" },
      emptyObjectSchema,
    );
  }

  async getSubmission(submissionId: string): Promise<JeffStoredSubmission> {
    return await this.request(
      `v1/invoice/submissions/${encodeURIComponent(submissionId)}`,
      { method: "GET" },
      submissionSchema,
    );
  }

  async getSubmissionRevision(submissionId: string) {
    return await this.request(
      `v1/invoice/submissions/${encodeURIComponent(submissionId)}/revision`,
      { method: "GET" },
      submissionRevisionSchema,
    );
  }

  async findSubmissionRevision(
    submissionId: string,
    idempotencyKey: string,
  ): Promise<z.infer<typeof submissionRevisionSchema> | undefined> {
    const result = await this.jsonRequest(
      `v1/invoice/submissions/${encodeURIComponent(submissionId)}/revisions:find`,
      "POST",
      { idempotencyKey },
      findSubmissionRevisionSchema,
    );
    return result.submissionRevision ?? undefined;
  }

  async appendSubmissionRevision(input: {
    submissionId: string;
    expectedRevision: number;
    idempotencyKey: string;
    state: z.infer<typeof jeffSubmissionStateSchema>;
    data: Record<string, unknown>;
    terminalOutcome?: "payment_sent" | "cancelled" | "operator_required" | "failed" | null;
  }): Promise<void> {
    await this.jsonRequest(
      `v1/invoice/submissions/${encodeURIComponent(input.submissionId)}/revisions`,
      "POST",
      {
        expectedRevision: input.expectedRevision,
        idempotencyKey: input.idempotencyKey,
        actor: { kind: "invoice_agent", reference: this.processorClientId, channel: "internal" },
        state: input.state,
        revision: input.data,
        ...(input.terminalOutcome === undefined
          ? {}
          : { terminalOutcome: input.terminalOutcome }),
      },
      mutationSchema,
    );
  }

  async recordTrackedDraft(input: {
    submissionId: string;
    expectedRevision: number;
    idempotencyKey: string;
    provider: "revolut" | "mercury" | "wise";
    draftReference: string;
    state: "drafted" | "payment_sent" | "missing" | "operator_required";
    observedAt: string;
  }): Promise<void> {
    await this.jsonRequest(
      `v1/invoice/submissions/${encodeURIComponent(input.submissionId)}/tracked-drafts`,
      "POST",
      {
        expectedRevision: input.expectedRevision,
        idempotencyKey: input.idempotencyKey,
        actor: { kind: "invoice_agent", reference: this.processorClientId, channel: "internal" },
        provider: input.provider,
        draftReference: input.draftReference,
        state: input.state,
        observedAt: input.observedAt,
        metadata: {},
      },
      trackedDraftSchema,
    );
  }

  async publishStatus(input: {
    submissionId: string;
    expectedRevision: number;
    idempotencyKey: string;
    kind:
      | "clarification_required"
      | "finance_review_required"
      | "tax_form_required"
      | "recipient_approval_required"
      | "draft_created"
      | "draft_missing"
      | "payment_sent"
      | "cancelled"
      | "operator_required"
      | "failed";
    state: z.infer<typeof jeffSubmissionStateSchema>;
    data: Record<string, unknown>;
    terminalOutcome?: "payment_sent" | "cancelled" | "operator_required" | "failed" | null;
  }): Promise<void> {
    await this.jsonRequest(
      `v1/invoice/submissions/${encodeURIComponent(input.submissionId)}/status-events`,
      "POST",
      {
        expectedRevision: input.expectedRevision,
        idempotencyKey: input.idempotencyKey,
        actor: { kind: "invoice_agent", reference: this.processorClientId, channel: "internal" },
        kind: input.kind,
        state: input.state,
        revision: input.data,
        payload: input.data,
        ...(input.terminalOutcome === undefined
          ? {}
          : { terminalOutcome: input.terminalOutcome }),
      },
      eventSchema,
    );
  }

  async loadPrivateObject(input: {
    privateObjectId: string;
    maxBytes: number;
  }): Promise<Buffer> {
    const response = await this.rawRequest(
      `v1/invoice/private-objects/${encodeURIComponent(input.privateObjectId)}/content`,
      { method: "GET" },
    );
    const contentLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(contentLength) && contentLength > input.maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error("Invoice private object exceeds the configured limit.");
    }
    if (!response.body) throw new Error("Invoice private object has no response body.");
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > input.maxBytes) {
        await reader.cancel();
        throw new Error("Invoice private object exceeds the configured limit.");
      }
      chunks.push(chunk.value);
    }
    const bytes = Buffer.concat(chunks);
    if (bytes.length === 0) {
      throw new Error("Invoice private object size is invalid.");
    }
    return bytes;
  }

  async loadLegacyProjection(
    runId: string,
    owner: InvoiceRunOwner,
  ): Promise<LegacyInvoiceProjection> {
    return await this.jsonRequest(
      `v1/invoice/${encodeURIComponent(runId)}:jeff-projection`,
      "POST",
      owner,
      projectionSchema,
    );
  }
}

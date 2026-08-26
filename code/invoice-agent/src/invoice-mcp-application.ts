import { TemporalClientError } from "@cirqle/orchestration";

import type { InvoiceIngressConfiguration } from "./config.js";
import { InvoiceHttpError } from "./invoice/http-client.js";
import {
  InvoiceIngressClient,
} from "./invoice/ingress-client.js";
import type { McpInvoiceActorIdentity } from "./invoice/source-identity.js";
import type {
  InvoiceRevisionReference,
  InvoiceTurnResult,
} from "./invoice/workflow-contracts.js";
import { InvoiceTemporalClient } from "./invoice/workflow-client.js";
import { boundedInvoiceText, InvoiceInputError } from "./invoice-input.js";
import type { InvoiceQuestion } from "./mcp-contracts.js";

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

class InvalidMcpInputError extends Error {}

type ResolvedMcpSource =
  | { status: "ready"; invoiceReference?: InvoiceRevisionReference }
  | { status: "busy" };

export type InvoiceMcpConversationResult =
  | {
      status: "answered";
      message: string;
      outcome: InvoiceTurnResult["outcome"];
    }
  | { status: "busy" | "invalid_input" | "unavailable" };

function decodeAttachment(
  contentBase64: string,
  maxBytes: number,
): Buffer | undefined {
  const encoded = contentBase64.replace(/\s+/g, "");
  if (!BASE64_PATTERN.test(encoded)) return undefined;
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.byteLength === 0 || bytes.byteLength > maxBytes) return undefined;
  return bytes;
}

function mapFailure(error: unknown): InvoiceMcpConversationResult {
  if (
    error instanceof InvoiceInputError ||
    error instanceof InvalidMcpInputError
  ) {
    return { status: "invalid_input" };
  }
  if (error instanceof InvoiceHttpError) {
    if (error.code === "conflict") return { status: "busy" };
    if (error.code === "invalid_input") return { status: "invalid_input" };
    return { status: "unavailable" };
  }
  if (error instanceof TemporalClientError) return { status: "unavailable" };
  return { status: "unavailable" };
}

export class InvoiceMcpApplication {
  constructor(
    private readonly configuration: InvoiceIngressConfiguration,
    private readonly invoiceApi: InvoiceIngressClient,
    private readonly temporal: InvoiceTemporalClient,
  ) {}

  async handleMcpConversation(
    actorId: string,
    question: InvoiceQuestion,
  ): Promise<InvoiceMcpConversationResult> {
    try {
      const text = boundedInvoiceText(
        question.question,
        this.configuration.limits.maxTextCharacters,
      );
      const openRun = await this.invoiceApi.findOpenInvoiceRun({
        channel: "mcp",
        actorId,
      });
      const source = await this.resolveSource(actorId, question, text, openRun);
      if (source.status === "busy") return { status: "busy" };

      const result = await this.temporal.submitMcpTurn(
        {
          channel: "mcp",
          actorId,
          requestId: question.requestId,
          idleTimeoutMs: this.configuration.limits.workflowIdleTimeoutMs,
        },
        {
          channel: "mcp",
          actorId,
          requestId: question.requestId,
          text,
          conversation: question.conversation ?? [],
          ...(source.invoiceReference
            ? { invoiceReference: source.invoiceReference }
            : {}),
        },
      );
      return {
        status: "answered",
        message: result.message,
        outcome: result.outcome,
      };
    } catch (error) {
      return mapFailure(error);
    }
  }

  private async resolveSource(
    actorId: string,
    question: InvoiceQuestion,
    text: string,
    openRun: Awaited<ReturnType<InvoiceIngressClient["findOpenInvoiceRun"]>>,
  ): Promise<ResolvedMcpSource> {
    if (
      openRun.status === "open" &&
      openRun.state !== "queued" &&
      openRun.state !== "analyzing"
    ) {
      return { status: "busy" };
    }
    if (openRun.status === "open") {
      return question.attachment
        ? { status: "busy" }
        : {
            status: "ready",
            invoiceReference: {
              runId: openRun.runId,
              snapshotId: openRun.snapshotId,
              inputRevisionId: openRun.inputRevisionId,
            },
          };
    }
    if (!question.attachment) {
      return { status: "ready" };
    }

    const identity: McpInvoiceActorIdentity = {
      channel: "mcp",
      actorId,
      requestId: question.requestId,
    };
    const created = await this.createAttachmentSource(
      identity,
      question.attachment,
      text,
    );
    return created.status === "busy"
      ? { status: "busy" }
      : {
          status: "ready",
          invoiceReference: {
            runId: created.runId,
            snapshotId: created.snapshotId,
            inputRevisionId: created.inputRevisionId,
          },
        };
  }

  private async createAttachmentSource(
    identity: McpInvoiceActorIdentity,
    attachment: NonNullable<InvoiceQuestion["attachment"]>,
    supplementalText: string,
  ) {
    const bytes = decodeAttachment(
      attachment.contentBase64,
      this.configuration.limits.maxMcpAttachmentBytes,
    );
    if (!bytes) throw new InvalidMcpInputError();
    return await this.invoiceApi.createAttachmentSource(
      identity,
      { mediaType: attachment.mediaType, bytes },
      supplementalText,
    );
  }
}

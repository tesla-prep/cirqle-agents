import { randomUUID } from "node:crypto";

import {
  analyzeInvoiceInputSchema,
  type AnalyzeInvoiceInput,
  type ClarificationContext,
  type InvoiceSource,
} from "./invoice-domain.js";
import type { RemoteInvoiceAttachment } from "./attachment-uploader.js";
import type { TelegramInboundMessage } from "./telegram-inbound-message.js";

export class InvoiceInputError extends Error {
  readonly code: "access_denied" | "text_empty" | "text_too_long";

  constructor(code: "access_denied" | "text_empty" | "text_too_long") {
    super(`Invoice input rejected: ${code}.`);
    this.name = "InvoiceInputError";
    this.code = code;
  }
}

export function authorizeTelegramSender(
  message: TelegramInboundMessage,
  allowlist: ReadonlySet<number>,
): void {
  if (
    message.senderTelegramUserId === undefined ||
    !allowlist.has(message.senderTelegramUserId)
  ) {
    throw new InvoiceInputError("access_denied");
  }
}

export function createInputRevisionId(): string {
  return randomUUID();
}

export function boundedInvoiceText(
  text: string,
  maxCharacters: number,
): string {
  const normalized = text.trim();
  if (!normalized) {
    throw new InvoiceInputError("text_empty");
  }
  if (normalized.length > maxCharacters) {
    throw new InvoiceInputError("text_too_long");
  }
  return normalized;
}

export function textInvoiceSource(text: string): InvoiceSource {
  return { type: "text", text };
}

export function attachmentInvoiceSource(
  attachment: RemoteInvoiceAttachment,
  supplementalText?: string,
): InvoiceSource {
  return {
    type: "attachment",
    attachmentId: attachment.attachmentId,
    mediaType: attachment.mediaType,
    expiresAt: attachment.expiresAt.toISOString(),
    ...(supplementalText ? { supplementalText } : {}),
  };
}

export function createAnalyzeInvoiceInput(options: {
  inputRevisionId: string;
  source: InvoiceSource;
  clarificationContext?: ClarificationContext;
}): AnalyzeInvoiceInput {
  const source =
    options.source.type === "text"
      ? { text: options.source.text }
      : {
          attachmentId: options.source.attachmentId,
          mediaType: options.source.mediaType,
          ...(options.source.supplementalText
            ? { supplementalText: options.source.supplementalText }
            : {}),
        };

  return analyzeInvoiceInputSchema.parse({
    inputRevisionId: options.inputRevisionId,
    ...source,
    ...(options.clarificationContext
      ? { clarificationContext: options.clarificationContext }
      : {}),
  });
}

export function serializeAgentInput(input: AnalyzeInvoiceInput): string {
  return JSON.stringify(input);
}

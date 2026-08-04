import { randomUUID } from "node:crypto";

import {
  analyzeInvoiceInputSchema,
  type AnalyzeInvoiceInput,
  type ClarificationContext,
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

function boundedText(text: string, maxCharacters: number): string {
  const normalized = text.trim();
  if (!normalized) {
    throw new InvoiceInputError("text_empty");
  }
  if (normalized.length > maxCharacters) {
    throw new InvoiceInputError("text_too_long");
  }
  return normalized;
}

export function createTextAnalyzeInvoiceInput(options: {
  inputRevisionId: string;
  text: string;
  maxCharacters: number;
  clarification?: ClarificationContext;
}): AnalyzeInvoiceInput {
  return analyzeInvoiceInputSchema.parse({
    inputRevisionId: options.inputRevisionId,
    source: {
      type: "text",
      text: boundedText(options.text, options.maxCharacters),
    },
    ...(options.clarification ? { clarification: options.clarification } : {}),
  });
}

export function createAttachmentAnalyzeInvoiceInput(options: {
  inputRevisionId: string;
  attachment: RemoteInvoiceAttachment;
  caption?: string;
  maxCharacters: number;
}): AnalyzeInvoiceInput {
  return analyzeInvoiceInputSchema.parse({
    inputRevisionId: options.inputRevisionId,
    source: {
      type: "attachment",
      attachmentId: options.attachment.attachmentId,
      mediaType: options.attachment.mediaType,
      ...(options.caption
        ? { caption: boundedText(options.caption, options.maxCharacters) }
        : {}),
    },
  });
}

export function serializeAgentInput(input: AnalyzeInvoiceInput): string {
  return JSON.stringify({
    task: "analyze_invoice",
    input,
  });
}

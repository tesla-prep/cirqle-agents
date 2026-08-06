import type { AnalyzeInvoiceInput } from "./invoice-domain.js";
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

export function serializeAgentInput(input: AnalyzeInvoiceInput): string {
  return JSON.stringify(input);
}

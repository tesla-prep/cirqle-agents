import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

import { z } from "zod";

import type { InvoiceEmailConfiguration } from "./config.js";
import type { PaymentWorkflowInput } from "./domain.js";
import type { FinanceChatAttachment } from "./finance-chat-contracts.js";
import { sha256, stableIdentifier } from "./identifiers.js";
import type { GBrainInvoiceClient } from "./service-clients.js";
import type { InvoiceEmailTemporalClient } from "./temporal/client.js";

const MAX_UPDATE_BYTES = 128 * 1024;
const updateSchema = z.object({
  update_id: z.number().int().nonnegative(),
  message: z.object({
    message_id: z.number().int().positive(),
    date: z.number().int().positive(),
    chat: z.object({ id: z.number().int() }).passthrough(),
    from: z.object({ id: z.number().int().positive() }).passthrough(),
    text: z.string().max(20_000).optional(),
    caption: z.string().max(20_000).optional(),
    document: z.object({
      file_id: z.string().min(1),
      mime_type: z.string().optional(),
      file_size: z.number().int().optional(),
    }).passthrough().optional(),
    photo: z.array(z.object({
      file_id: z.string().min(1),
      file_size: z.number().int().optional(),
    }).passthrough()).optional(),
    media_group_id: z.string().optional(),
    reply_to_message: z.object({ message_id: z.number().int().positive() }).passthrough().optional(),
  }).passthrough().optional(),
}).passthrough();
type TelegramMessage = NonNullable<z.infer<typeof updateSchema>["message"]>;

const INVOICE_FILE_TYPES: ReadonlySet<string> = new Set(["application/pdf", "image/jpeg", "image/png", "image/webp"]);

// The file an approver posted, or why Jeff cannot take it.
function invoiceFile(message: TelegramMessage, maxBytes: number): FinanceChatAttachment | string | undefined {
  const photo = message.photo?.at(-1);
  const file = message.document
    ? { fileId: message.document.file_id, mediaType: message.document.mime_type ?? "", size: message.document.file_size }
    : photo ? { fileId: photo.file_id, mediaType: "image/jpeg", size: photo.file_size } : undefined;
  if (!file) return undefined;
  // Telegram delivers an album as separate messages, so its pages would
  // become separate invoices.
  if (message.media_group_id) return "Send each invoice as one message; put a multi-page invoice into one PDF. These files were not processed.";
  if (!INVOICE_FILE_TYPES.has(file.mediaType)) return "Jeff reads invoices as PDF, JPEG, PNG or WEBP files. This file was not processed.";
  if ((file.size ?? 0) > maxBytes) return `This file is larger than ${Math.floor(maxBytes / (1024 * 1024))} MB. It was not processed.`;
  return { fileId: file.fileId, mediaType: file.mediaType as FinanceChatAttachment["mediaType"] };
}

export type TelegramWebhookResult =
  | { status: "accepted" }
  | { status: "reply"; chatId: number; text: string };

export class TelegramWebhookValidationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "TelegramWebhookValidationError";
  }
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export class TelegramWebhookApplication {
  constructor(
    private readonly configuration: InvoiceEmailConfiguration,
    private readonly gbrain: GBrainInvoiceClient,
    private readonly temporal: InvoiceEmailTemporalClient,
  ) {}

  async handle(request: IncomingMessage): Promise<TelegramWebhookResult> {
    const secret = request.headers["x-telegram-bot-api-secret-token"];
    if (typeof secret !== "string" || !safeEqual(secret, this.configuration.telegram.webhookSecret)) {
      throw new TelegramWebhookValidationError("Telegram webhook authentication failed.");
    }
    let update: z.infer<typeof updateSchema>;
    try {
      update = updateSchema.parse(await this.readJson(request));
    } catch (error) {
      if (error instanceof TelegramWebhookValidationError) throw error;
      throw new TelegramWebhookValidationError("Telegram update is invalid.", { cause: error });
    }
    const message = update.message;
    if (!message) return { status: "accepted" };
    const chatId = message.chat.id;
    const userId = message.from.id;

    if (chatId === this.configuration.telegram.financeChatId) {
      const financeText = (message.text ?? message.caption ?? "").trim();
      const attachment = invoiceFile(message, this.configuration.limits.maxAttachmentBytes);
      if (!financeText && !attachment) return { status: "accepted" };
      if (!this.configuration.telegram.financeApproverUserIds.has(userId)) {
        return { status: "reply", chatId, text: "This finance action is not authorized." };
      }
      if (typeof attachment === "string") return { status: "reply", chatId, text: attachment };
      const privateObjectId = financeText ? stableIdentifier("finance_input", String(update.update_id)) : undefined;
      if (privateObjectId) await this.gbrain.savePrivateObject({ privateObjectId,
        idempotencyKey: stableIdentifier("private_write", privateObjectId),
        readerClientId: this.configuration.gbrain.clientId,
        mediaType: "text/plain", bytes: Buffer.from(financeText),
      });
      await this.temporal.startFinanceChat({ updateId: String(update.update_id),
        ...(privateObjectId ? { privateObjectId } : {}),
        userId, chatId, messageId: message.message_id,
        ...(message.reply_to_message ? { replyToMessageId: message.reply_to_message.message_id } : {}),
        ...(attachment ? { attachment } : {}),
      });
      return { status: "accepted" };
    }

    if (!message.text) return { status: "accepted" };
    const text = message.text.trim();

    if (chatId !== this.configuration.telegram.employeeChatId
      || !this.configuration.telegram.employeeUserIds.has(userId)) {
      return {
        status: "reply",
        chatId,
        text: `Please submit invoices by email to ${this.configuration.gmail.mailboxAddress}.`,
      };
    }

    if (/^\/followup\b/i.test(text)) return { status: "reply", chatId,
      text: "Sender clarifications are approved in the finance chat. Ask Jeff to review the invoice there." };

    const reply = /^\/reply\s+([A-Za-z0-9._:-]+)\s+([\s\S]+)$/i.exec(text);
    if (reply?.[1] && reply[2]) {
      const privateObjectId = stableIdentifier("private", "telegram_reply", String(update.update_id));
      await this.gbrain.savePrivateObject({
        privateObjectId,
        idempotencyKey: stableIdentifier("private_write", "telegram_reply", String(update.update_id)),
        readerClientId: this.configuration.invoiceAgentProcessorClientId,
        mediaType: "text/plain",
        bytes: Buffer.from(reply[2], "utf8"),
      });
      const signaled = await this.temporal.signalRequesterReply(reply[1], {
        idempotencyKey: stableIdentifier("telegram_reply", String(update.update_id)),
        messageId: String(message.message_id),
        privateObjectId,
        receivedAt: new Date(message.date * 1_000).toISOString(),
        channel: "telegram",
        mediaType: "text/plain",
        actorReference: stableIdentifier("telegram_employee", String(userId)),
        conversationReference: stableIdentifier("telegram_thread", String(chatId), String(userId)),
      });
      return signaled
        ? { status: "accepted" }
        : { status: "reply", chatId, text: "This request has no active workflow." };
    }

    const invoice = /^\/invoice\s+([\s\S]+)$/i.exec(text)?.[1]?.trim();
    if (!invoice) {
      return { status: "reply", chatId, text: "Use /invoice <details>, /reply <request-id> <answer>, or /followup <request-id> <email>." };
    }
    const paymentRequestId = stableIdentifier("payment_request", "telegram", String(update.update_id));
    const conversationReference = stableIdentifier("telegram_thread", String(chatId), String(userId));
    const privateObjectId = stableIdentifier("private", "telegram", String(update.update_id));
    const bytes = Buffer.from(invoice, "utf8");
    await this.gbrain.savePrivateObject({
      privateObjectId,
      idempotencyKey: stableIdentifier("private_write", "telegram", String(update.update_id)),
      readerClientId: this.configuration.invoiceAgentProcessorClientId,
      mediaType: "text/plain",
      bytes,
    });
    const resolved = await this.gbrain.resolvePaymentRequest({
      requestId: paymentRequestId,
      sourceRequestKey: stableIdentifier("telegram_source", String(update.update_id)),
      sourceChannel: "telegram",
      sourceConversationReference: conversationReference,
      senderContact: {},
      state: "verifying",
      missingItems: [],
      idempotencyKey: stableIdentifier("request_create", "telegram", String(update.update_id)),
      revision: {
        schemaVersion: "1",
        sourceMessageReference: String(message.message_id),
        sourcePrivateObjectReference: privateObjectId,
        mediaType: "text/plain",
        telegramChatId: chatId,
        telegramEmployeeReference: stableIdentifier("telegram_employee", String(userId)),
      },
    });
    const workflowInput: PaymentWorkflowInput = {
      paymentRequestId: resolved.paymentRequest.requestId,
      sourceChannel: "telegram",
      sourceConversationReference: conversationReference,
      sourceMessageId: String(message.message_id),
      privateObjectId,
      mediaType: "text/plain",
      missingItems: [],
      duplicateFingerprint: sha256(bytes),
      businessTimeZone: this.configuration.business.timeZone,
      businessHolidays: [...this.configuration.business.holidays],
      statusPollMs: this.configuration.limits.statusPollMs,
      reportingPollMs: this.configuration.limits.reportingPollMs,
    };
    await this.temporal.startPaymentRequest(workflowInput);
    return { status: "accepted" };
  }

  private async readJson(request: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      const bytes = chunk as Buffer;
      size += bytes.length;
      if (size > MAX_UPDATE_BYTES) {
        throw new TelegramWebhookValidationError("Telegram update is too large.");
      }
      chunks.push(bytes);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  }
}

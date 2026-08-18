import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

import { z } from "zod";

import type { InvoiceEmailConfiguration } from "./config.js";
import type { PaymentWorkflowInput } from "./domain.js";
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
  }).passthrough().optional(),
}).passthrough();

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
    if (!message?.text) return { status: "accepted" };
    const chatId = message.chat.id;
    const userId = message.from.id;
    const text = message.text.trim();

    if (chatId === this.configuration.telegram.financeChatId) {
      if (!this.configuration.telegram.financeApproverUserIds.has(userId)) {
        return { status: "reply", chatId, text: "This finance action is not authorized." };
      }
      const process = /^\/process\s+([A-Za-z0-9._:-]+)\s+(revolut|mercury|wise)$/i.exec(text);
      const reject = /^\/reject\s+([A-Za-z0-9._:-]+)$/i.exec(text);
      const paymentRequestId = process?.[1] ?? reject?.[1];
      if (!paymentRequestId) {
        return { status: "reply", chatId, text: "Use /process <request-id> <provider> or /reject <request-id>." };
      }
      const paymentRequest = await this.gbrain.getPaymentRequest(paymentRequestId);
      if (
        paymentRequest.state !== "awaiting_finance_review"
        || !paymentRequest.reviewReference
      ) {
        return { status: "reply", chatId, text: "This request has no active finance review." };
      }
      const signaled = await this.temporal.signalFinanceDecision(paymentRequestId, {
        idempotencyKey: stableIdentifier("telegram_finance", String(update.update_id)),
        approverReference: stableIdentifier("finance_approver", String(userId)),
        paymentRequestRevision: paymentRequest.revision,
        reviewReference: paymentRequest.reviewReference,
        decision: process ? "process" : "reject",
        ...(process?.[2]
          ? { provider: process[2].toLowerCase() as "revolut" | "mercury" | "wise" }
          : {}),
      });
      return signaled
        ? { status: "accepted" }
        : { status: "reply", chatId, text: "This request has no active workflow." };
    }

    if (chatId !== this.configuration.telegram.employeeChatId
      || !this.configuration.telegram.employeeUserIds.has(userId)) {
      return {
        status: "reply",
        chatId,
        text: `Please submit invoices by email to ${this.configuration.gmail.mailboxAddress}.`,
      };
    }

    const followup = /^\/followup\s+([A-Za-z0-9._:-]+)\s+([^\s]+)$/i.exec(text);
    if (followup?.[1] && followup[2]) {
      const recipientResult = z.email().safeParse(followup[2].toLowerCase());
      if (!recipientResult.success) {
        return { status: "reply", chatId, text: "Use a valid email address for /followup." };
      }
      const recipient = recipientResult.data;
      const [paymentRequest, currentRevision] = await Promise.all([
        this.gbrain.getPaymentRequest(followup[1]),
        this.gbrain.getPaymentRequestRevision(followup[1]),
      ]);
      if (
        paymentRequest.sourceChannel !== "telegram"
        || paymentRequest.state !== "awaiting_requester"
        || currentRevision.data.telegramEmployeeReference
          !== stableIdentifier("telegram_employee", String(userId))
      ) {
        return { status: "reply", chatId, text: "This request cannot start a contractor follow-up." };
      }
      await this.gbrain.enqueueNotification({
        paymentRequestId: paymentRequest.requestId,
        idempotencyKey: stableIdentifier("followup", String(update.update_id)),
        category: "requester_notification",
        purpose: "authorized_contractor_followup",
        destinationReference: stableIdentifier("email", recipient),
        payload: {
          channel: "email_new",
          recipient,
          subject: `Invoice information request ${paymentRequest.requestId}`,
          plainText: `CIRQLE Finance is following up on payment request ${paymentRequest.requestId}. Please provide: ${paymentRequest.missingItems.join(", ") || "the requested invoice details"}.`,
          employeeReference: stableIdentifier("telegram_employee", String(userId)),
        },
      });
      return { status: "accepted" };
    }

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

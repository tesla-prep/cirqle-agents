import { createHmac } from "node:crypto";

import { z } from "zod";

import type { InvoiceEmailConfiguration } from "./config.js";
import type { GmailAdapter } from "./gmail-adapter.js";
import { invoiceLabel } from "./invoice-display.js";
import { stableIdentifier, financeReplyBindingId } from "./identifiers.js";
import type {
  ClaimedOutbox,
  GBrainInvoiceClient,
} from "./service-clients.js";
import type { TelegramAdapter } from "./telegram-adapter.js";

const emailPayloadSchema = z.object({
  channel: z.literal("email"),
  threadId: z.string(),
  inReplyToInternetMessageId: z.string(),
  recipient: z.email(),
  subject: z.string(),
  plainText: z.string(),
  clarificationReference: z.string().optional(),
}).strict();
const telegramPayloadSchema = z.object({
  channel: z.literal("telegram"),
  chatId: z.number().int(),
  text: z.string(),
  clarificationReference: z.string().optional(),
  reviewReference: z.string().nullable().optional(),
}).strict();
const telegramDocumentPayloadSchema = z.object({
  channel: z.literal("telegram_document"),
  chatId: z.number().int(),
  privateObjectId: z.string().min(1),
  mediaType: z.enum(["application/pdf", "image/jpeg", "image/png", "image/webp", "text/plain"]),
  fileName: z.string().regex(/^invoice\.(pdf|jpg|png|webp|txt)$/),
  caption: z.string().max(1024),
}).strict();
const newEmailPayloadSchema = z.object({
  channel: z.literal("email_new"),
  recipient: z.email(),
  subject: z.string(),
  plainText: z.string(),
  employeeReference: z.string(),
}).strict();

interface DispatcherDependencies {
  configuration: InvoiceEmailConfiguration;
  gbrain: GBrainInvoiceClient;
  gmail: GmailAdapter;
  telegram: TelegramAdapter;
}

type Delivery = ClaimedOutbox["deliveries"][number];

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string").slice(-19)
    : [];
}

export class InvoiceOutboxDispatcher {
  constructor(private readonly dependencies: DispatcherDependencies) {}

  async dispatchOnce(): Promise<number> {
    const categories: Delivery["category"][] = [];
    if (this.dependencies.configuration.features.callbacks) categories.push("status_event");
    if (this.dependencies.configuration.features.outbound) {
      categories.push("requester_notification", "finance_notification");
    }
    if (categories.length === 0) return 0;
    const claimed = await this.dependencies.gbrain.claimOutbox(categories);
    for (const delivery of claimed.deliveries) {
      await this.dispatchDelivery(delivery, claimed.reservationToken);
    }
    return claimed.deliveries.length;
  }

  private async dispatchDelivery(
    delivery: Delivery,
    reservationToken: string,
  ): Promise<void> {
    try {
      if (delivery.category === "status_event") {
        await this.sendStatusCallback(delivery);
      } else {
        await this.sendNotification(delivery);
      }
      await this.dependencies.gbrain.settleOutbox({
        deliveryId: delivery.deliveryId,
        reservationToken,
        outcome: "confirmed",
      });
    } catch (error) {
      const definite = error instanceof DefiniteDeliveryFailure;
      await this.dependencies.gbrain.settleOutbox({
        deliveryId: delivery.deliveryId,
        reservationToken,
        outcome: definite ? "rejected" : "ambiguous",
        ...(definite
          ? { retryAt: new Date(Date.now() + 60_000).toISOString() }
          : {}),
      });
    }
  }

  private async sendNotification(delivery: Delivery): Promise<void> {
    // Old automatic clarification/reminder jobs must never bypass the new gate.
    if (delivery.category === "requester_notification"
      && !["receipt", "draft_placed", "payment_sent", "approved_clarification"].includes(delivery.purpose)) return;
    if (delivery.purpose === "approved_clarification") {
      if (!delivery.paymentRequestId || typeof delivery.payload.clarificationReference !== "string") return;
      const request = await this.dependencies.gbrain.getPaymentRequest(delivery.paymentRequestId);
      const revision = await this.dependencies.gbrain.getPaymentRequestRevision(delivery.paymentRequestId);
      if (request.state !== "awaiting_requester" || request.terminalOutcome !== null
        || revision.data.clarificationReference !== delivery.payload.clarificationReference
        || revision.data.approvedClarificationReference !== delivery.payload.clarificationReference
        || typeof revision.data.clarificationApproverReference !== "string") return;
    }
    const document = telegramDocumentPayloadSchema.safeParse(delivery.payload);
    if (document.success) {
      if (delivery.category !== "finance_notification" || delivery.purpose !== "invoice_document"
        || !delivery.paymentRequestId
        || document.data.chatId !== this.dependencies.configuration.telegram.financeChatId
        || delivery.destinationReference !== stableIdentifier("telegram", String(document.data.chatId))) {
        throw new DefiniteDeliveryFailure();
      }
      let bytes: Buffer;
      try {
        // Resolve private content only after checking the configured finance destination.
        await this.dependencies.gbrain.getPaymentRequest(delivery.paymentRequestId);
        const metadata = await this.dependencies.gbrain.findPrivateObject(document.data.privateObjectId);
        if (!metadata || metadata.mediaType !== document.data.mediaType) throw new Error("Invalid invoice source.");
        bytes = await this.dependencies.gbrain.loadPrivateObject(
          document.data.privateObjectId, this.dependencies.configuration.limits.maxAttachmentBytes,
        );
      } catch {
        // No Telegram write has happened yet, so a bounded retry is safe.
        throw new DefiniteDeliveryFailure();
      }
      const sent = await this.dependencies.telegram.sendDocument(document.data.chatId, {
        bytes, mediaType: document.data.mediaType,
        fileName: document.data.fileName, caption: document.data.caption,
      });
      // The document identifies an invoice, not a particular question revision.
      await this.recordFinanceBinding(delivery.paymentRequestId, document.data.chatId, sent.providerMessageId, null);
      return;
    }
    const email = emailPayloadSchema.safeParse(delivery.payload);
    if (email.success) {
      if (!delivery.paymentRequestId) throw new DefiniteDeliveryFailure();
      const sent = await this.dependencies.gmail.sendReply({
        threadId: email.data.threadId,
        inReplyToInternetMessageId: email.data.inReplyToInternetMessageId,
        recipient: email.data.recipient,
        subject: email.data.subject,
        plainText: email.data.plainText,
      });
      const sentMessage = await this.dependencies.gmail.loadMessage(sent.providerMessageId);
      if (sentMessage.threadId !== email.data.threadId) {
        throw new Error("Sent Gmail reply was loaded from an unexpected thread.");
      }
      await this.recordOutboundMessage(
        delivery,
        sentMessage.internetMessageId,
        { kind: "service", reference: this.dependencies.configuration.gbrain.clientId },
      );
      if (delivery.purpose === "approved_clarification") {
        const [request, currentRevision] = await Promise.all([
          this.dependencies.gbrain.getPaymentRequest(delivery.paymentRequestId),
          this.dependencies.gbrain.getPaymentRequestRevision(delivery.paymentRequestId),
        ]);
        await this.dependencies.gbrain.enqueueNotification({
          paymentRequestId: delivery.paymentRequestId,
          idempotencyKey: stableIdentifier("notify", delivery.deliveryId, "sent"),
          category: "finance_notification", purpose: "clarification_sent",
          destinationReference: stableIdentifier("telegram", String(this.dependencies.configuration.telegram.financeChatId)),
          payload: { channel: "telegram", chatId: this.dependencies.configuration.telegram.financeChatId,
            text: `${invoiceLabel(delivery.paymentRequestId, currentRevision.data.facts)}: the approved questions were emailed to ${request.senderContact.email ?? "the supplier"}.`,
            reviewReference: email.data.clarificationReference ?? null,
          },
        });
      }
      return;
    }
    const newEmail = newEmailPayloadSchema.safeParse(delivery.payload);
    if (newEmail.success) {
      if (!delivery.paymentRequestId) throw new DefiniteDeliveryFailure();
      const sent = await this.dependencies.gmail.sendMessage({
        recipient: newEmail.data.recipient,
        subject: newEmail.data.subject,
        plainText: newEmail.data.plainText,
      });
      const sentMessage = await this.dependencies.gmail.loadMessage(sent.providerMessageId);
      if (sentMessage.threadId !== sent.threadId) {
        throw new Error("Sent Gmail message was loaded from an unexpected thread.");
      }
      const [request, currentRevision] = await Promise.all([
        this.dependencies.gbrain.getPaymentRequest(delivery.paymentRequestId),
        this.dependencies.gbrain.getPaymentRequestRevision(delivery.paymentRequestId),
      ]);
      await this.dependencies.gbrain.appendPaymentRequest({
        requestId: request.requestId,
        expectedRevision: request.revision,
        idempotencyKey: stableIdentifier("followup_thread", delivery.deliveryId),
        actor: {
          kind: "telegram_employee",
          reference: newEmail.data.employeeReference,
          channel: "telegram",
        },
        state: request.state,
        missingItems: request.missingItems,
        revision: {
          ...currentRevision.data,
          schemaVersion: "1",
          contractorConversationReference: sent.threadId,
          contractorInternetMessageReference: sentMessage.internetMessageId,
          contractorDestinationEmail: newEmail.data.recipient,
          contractorSubject: newEmail.data.subject,
          lastRequesterChannel: "email",
          lastRequesterConversationReference: sent.threadId,
          lastRequesterInternetMessageReference: sentMessage.internetMessageId,
          outboundInternetMessageReferences: [
            ...stringList(currentRevision.data.outboundInternetMessageReferences),
            sentMessage.internetMessageId,
          ],
        },
        ...(request.submissionId ? { submissionId: request.submissionId } : {}),
        ...(request.reviewReference ? { reviewReference: request.reviewReference } : {}),
      });
      return;
    }
    const telegram = telegramPayloadSchema.safeParse(delivery.payload);
    if (!telegram.success) throw new DefiniteDeliveryFailure();
    const allowedChat = telegram.data.chatId === this.dependencies.configuration.telegram.employeeChatId
      || telegram.data.chatId === this.dependencies.configuration.telegram.financeChatId;
    if (!allowedChat) throw new DefiniteDeliveryFailure();
    // A review may contain several questions. Keep every chunk reply-addressable
    // and below Telegram's limit, including text made entirely of surrogate pairs.
    const characters = Array.from(telegram.data.text);
    for (let offset = 0; offset < characters.length; offset += 1800) {
      const sent = await this.dependencies.telegram.sendMessage(
        telegram.data.chatId, characters.slice(offset, offset + 1800).join(""),
      );
      if (delivery.paymentRequestId && telegram.data.chatId === this.dependencies.configuration.telegram.financeChatId) {
        await this.recordFinanceBinding(delivery.paymentRequestId, telegram.data.chatId,
          sent.providerMessageId, telegram.data.reviewReference ?? null);
      }
    }
  }

  private async recordFinanceBinding(
    paymentRequestId: string, chatId: number, messageId: string, reviewReference: string | null,
  ): Promise<void> {
    const id = financeReplyBindingId(chatId, messageId);
    await this.dependencies.gbrain.savePrivateObject({ privateObjectId: id,
      idempotencyKey: stableIdentifier("private_write", id),
      readerClientId: this.dependencies.configuration.gbrain.clientId,
      // text/plain: GBrain private objects do not accept application/json.
      mediaType: "text/plain", bytes: Buffer.from(JSON.stringify({ paymentRequestId, reviewReference })),
    });
  }

  private async recordOutboundMessage(
    delivery: Delivery,
    internetMessageId: string,
    actor: { kind: string; reference: string },
  ): Promise<void> {
    if (!delivery.paymentRequestId) throw new DefiniteDeliveryFailure();
    const [request, currentRevision] = await Promise.all([
      this.dependencies.gbrain.getPaymentRequest(delivery.paymentRequestId),
      this.dependencies.gbrain.getPaymentRequestRevision(delivery.paymentRequestId),
    ]);
    // Terminal notifications need no reply-routing link, and terminal request
    // revisions are intentionally immutable.
    if (request.terminalOutcome !== null) return;
    await this.dependencies.gbrain.appendPaymentRequest({
      requestId: request.requestId,
      expectedRevision: request.revision,
      idempotencyKey: stableIdentifier("outbound_message", delivery.deliveryId),
      actor: { ...actor, channel: actor.kind === "service" ? "internal" : "telegram" },
      state: request.state,
      missingItems: request.missingItems,
      revision: {
        ...currentRevision.data,
        schemaVersion: "1",
        outboundInternetMessageReferences: [
          ...stringList(currentRevision.data.outboundInternetMessageReferences),
          internetMessageId,
        ],
        ...(delivery.purpose === "approved_clarification" ? {
          sentClarificationReference: delivery.payload.clarificationReference,
          sentClarificationInternetMessageReference: internetMessageId,
        } : {}),
      },
      ...(request.submissionId ? { submissionId: request.submissionId } : {}),
      ...(request.reviewReference ? { reviewReference: request.reviewReference } : {}),
    });
  }

  private async sendStatusCallback(delivery: Delivery): Promise<void> {
    const expectedReference = stableIdentifier(
      "callback",
      this.dependencies.configuration.callback.publicUrl,
    );
    if (delivery.destinationReference !== expectedReference) {
      throw new DefiniteDeliveryFailure();
    }
    const body = JSON.stringify(delivery.payload);
    const timestamp = String(Math.floor(Date.now() / 1_000));
    const signature = createHmac(
      "sha256",
      this.dependencies.configuration.callback.signingKey,
    ).update(timestamp).update(".").update(body).digest("hex");
    let response: Response;
    try {
      response = await fetch(this.dependencies.configuration.callback.publicUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-jeff-timestamp": timestamp,
          "x-jeff-signature": `sha256=${signature}`,
        },
        body,
        signal: AbortSignal.timeout(this.dependencies.configuration.gbrain.timeoutMs),
      });
    } catch {
      throw new Error("Callback delivery outcome is ambiguous.");
    }
    await response.body?.cancel().catch(() => undefined);
    if (response.status >= 500 || response.status === 409) {
      throw new DefiniteDeliveryFailure();
    }
    if (!response.ok) throw new Error("Callback delivery was rejected ambiguously.");
  }
}

class DefiniteDeliveryFailure extends Error {}

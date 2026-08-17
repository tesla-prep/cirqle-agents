import { createHmac } from "node:crypto";

import { z } from "zod";

import type { InvoiceEmailConfiguration } from "./config.js";
import type { GmailAdapter } from "./gmail-adapter.js";
import { stableIdentifier } from "./identifiers.js";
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
}).strict();
const telegramPayloadSchema = z.object({
  channel: z.literal("telegram"),
  chatId: z.number().int(),
  text: z.string(),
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
    await this.dependencies.telegram.sendMessage(
      telegram.data.chatId,
      telegram.data.text,
    );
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

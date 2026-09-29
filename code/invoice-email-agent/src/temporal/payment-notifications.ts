import type { InvoiceEmailConfiguration } from "../config.js";
import type {
  JeffSubmissionView,
  PaymentRequestRevision,
  PaymentRequestView,
  PaymentWorkflowInput,
} from "../domain.js";
import type { FinanceNoticeFacts } from "../finance-chat-agent.js";
import { invoiceLabel } from "../invoice-display.js";
import { stableIdentifier } from "../identifiers.js";
import type { PaymentDependencies } from "./payment-activity-dependencies.js";

const MISSING_ITEM_LABELS: Readonly<Record<string, string>> = {
  supplierName: "supplier name",
  paymentRecipientName: "payment recipient name",
  amount: "invoice amount",
  currency: "invoice currency",
  paymentReference: "payment reference",
  invoiceAttachment: "invoice file as a PDF or supported image attachment",
  invoiceDetails: "details requested in our last message",
};

function replySubject(subject: string): string {
  return /^re:/i.test(subject) ? subject : `Re: ${subject}`;
}

function financeDestination(configuration: InvoiceEmailConfiguration): string {
  return stableIdentifier("telegram", String(configuration.telegram.financeChatId));
}

export function missingText(items: readonly string[]): string {
  return items.length === 0
    ? ""
    : `\n\nWe still need: ${missingItemList(items)}. Please reply in this conversation with all available details.`;
}

export function missingItemList(items: readonly string[]): string {
  return items.map(item => MISSING_ITEM_LABELS[item] ?? "additional invoice details").join(", ");
}

export function staleDecisionText(label: string): string {
  return `${label} has changed since that message. Your instruction was not applied. Review the latest update and try again.`;
}

// Invoice Agent writes questions in Markdown. A plain-text email shows the
// asterisks literally, so "**USD 2,558 total**" reaches the sender as noise.
function plainText(value: string): string {
  return value.replace(/\*\*(.+?)\*\*/g, "$1").replace(/(^|\s)\*(\S.*?)\*(?=\s|$)/g, "$1$2");
}

export function clarificationText(view: JeffSubmissionView): string {
  const questions = view.questions.map(item => plainText(item.question).trim()).filter(Boolean);
  return questions.length > 0
    ? `Thanks — we are reviewing your invoice. To continue, please answer: ${questions.join(" ")}`
    : `Thanks — we are reviewing your invoice.${missingText(view.missingItems)}`;
}

function requesterDelivery(
  request: PaymentRequestView,
  revision: PaymentRequestRevision,
  plainText: string,
): { destinationReference: string; payload: Record<string, unknown> } {
  const contractorConversation = revision.data.contractorConversationReference;
  const lastConversation = revision.data.lastRequesterConversationReference;
  const useContractor = revision.data.lastRequesterChannel === "email"
    && request.sourceChannel === "telegram"
    && typeof contractorConversation === "string"
    && lastConversation === contractorConversation;
  if (request.sourceChannel === "telegram" && !useContractor) {
    const chatId = revision.data.telegramChatId;
    if (typeof chatId !== "number" || !Number.isInteger(chatId)) {
      throw new Error("Telegram request has no stored chat.");
    }
    return {
      destinationReference: stableIdentifier("telegram", String(chatId)),
      payload: { channel: "telegram", chatId, text: plainText },
    };
  }
  const sourceInternetMessageId = revision.data.sourceInternetMessageReference;
  const subject = useContractor
    ? revision.data.contractorSubject
    : revision.data.sourceSubject;
  const threadId = useContractor
    ? contractorConversation
    : request.sourceConversationReference;
  const recipient = useContractor
    ? revision.data.contractorDestinationEmail
    : request.senderContact.replyTo ?? request.senderContact.email;
  const inReplyToInternetMessageId = useContractor
    ? revision.data.lastRequesterInternetMessageReference
      ?? revision.data.contractorInternetMessageReference
    : revision.data.lastRequesterInternetMessageReference
      ?? sourceInternetMessageId;
  if (
    (!useContractor && typeof sourceInternetMessageId !== "string")
    || typeof subject !== "string"
    || typeof threadId !== "string"
    || typeof recipient !== "string"
    || typeof inReplyToInternetMessageId !== "string"
  ) {
    throw new Error("Email request has incomplete conversation metadata.");
  }
  return {
    destinationReference: stableIdentifier("email", threadId),
    payload: {
      channel: "email",
      threadId,
      inReplyToInternetMessageId,
      recipient,
      subject: replySubject(subject),
      plainText,
    },
  };
}

export function createPaymentNotifications(dependencies: PaymentDependencies) {
  return {
    // One idempotency key per document, so the first caller decides the caption
    // and later calls are silently ignored rather than posting the file twice.
    async enqueueFinanceDocument(
      input: Pick<PaymentWorkflowInput, "paymentRequestId" | "privateObjectId" | "mediaType">,
      caption?: string,
    ): Promise<void> {
      const extensions: Record<PaymentWorkflowInput["mediaType"], string> = {
        "application/pdf": "pdf", "image/jpeg": "jpg", "image/png": "png",
        "image/webp": "webp", "text/plain": "txt",
      };
      await dependencies.gbrain.enqueueNotification({
        paymentRequestId: input.paymentRequestId,
        idempotencyKey: stableIdentifier("finance_document", input.paymentRequestId, input.privateObjectId),
        category: "finance_notification", purpose: "invoice_document",
        destinationReference: financeDestination(dependencies.configuration),
        payload: {
          channel: "telegram_document", chatId: dependencies.configuration.telegram.financeChatId,
          privateObjectId: input.privateObjectId, mediaType: input.mediaType,
          fileName: `invoice.${extensions[input.mediaType]}`,
          caption: (caption ?? `${invoiceLabel(input.paymentRequestId, undefined)}\nReply to this message to ask about it or give an instruction.`).slice(0, 1000),
        },
      });
    },

    async enqueueRequester(
      input: PaymentWorkflowInput,
      purpose: string,
      idempotencyKey: string,
      text: string,
      clarificationReference?: string,
    ): Promise<void> {
      const [request, revision] = await Promise.all([
        dependencies.gbrain.getPaymentRequest(input.paymentRequestId),
        dependencies.gbrain.getPaymentRequestRevision(input.paymentRequestId),
      ]);
      // The sender gets no internal identifier: replies are matched by email
      // thread, and the id means nothing to them.
      const delivery = requesterDelivery(request, revision, text);
      await dependencies.gbrain.enqueueNotification({
        paymentRequestId: input.paymentRequestId,
        idempotencyKey,
        category: "requester_notification",
        purpose,
        destinationReference: delivery.destinationReference,
        payload: { ...delivery.payload, ...(clarificationReference ? { clarificationReference } : {}) },
      });
    },

    async enqueueFinance(
      input: PaymentWorkflowInput,
      purpose: string,
      idempotencyKey: string,
      text: string,
    ): Promise<void> {
      const request = await dependencies.gbrain.getPaymentRequest(input.paymentRequestId);
      await dependencies.gbrain.enqueueNotification({
        paymentRequestId: input.paymentRequestId,
        idempotencyKey,
        category: "finance_notification",
        purpose,
        destinationReference: financeDestination(dependencies.configuration),
        payload: {
          channel: "telegram",
          chatId: dependencies.configuration.telegram.financeChatId,
          text,
          reviewReference: request.reviewReference,
        },
      });
    },

    // The model writes a new text on every call, and GBrain rejects a
    // notification key reused with different content. The first text is
    // stored, so a retried activity posts the same message.
    async enqueueComposedFinance(
      input: PaymentWorkflowInput,
      purpose: string,
      idempotencyKey: string,
      compose: () => Promise<string>,
    ): Promise<void> {
      const textReference = stableIdentifier("finance_text", idempotencyKey);
      let text: string;
      if (await dependencies.gbrain.findPrivateObject(textReference)) {
        text = (await dependencies.gbrain.loadPrivateObject(textReference)).toString("utf8");
      } else {
        text = await compose();
        await dependencies.gbrain.savePrivateObject({
          privateObjectId: textReference,
          idempotencyKey: stableIdentifier("private_write", textReference),
          readerClientId: dependencies.configuration.gbrain.clientId,
          mediaType: "text/plain",
          bytes: Buffer.from(text),
        });
      }
      await this.enqueueFinance(input, purpose, idempotencyKey, text);
    },

    // Jeff explains the situation from facts. A model outage must not hide
    // it, so the fixed text is the fallback.
    async enqueueExplainedFinance(
      input: PaymentWorkflowInput,
      purpose: string,
      idempotencyKey: string,
      header: string,
      facts: FinanceNoticeFacts,
      fallbackText: string,
    ): Promise<void> {
      await this.enqueueComposedFinance(input, purpose, idempotencyKey, async () => {
        try {
          const explained = await dependencies.finance.explainToFinance(facts);
          if (explained) return `${header}\n\n${explained}`;
        } catch {
          // Fall through to the fixed text.
        }
        return fallbackText;
      });
    },
  };
}

export type PaymentNotifications = ReturnType<typeof createPaymentNotifications>;

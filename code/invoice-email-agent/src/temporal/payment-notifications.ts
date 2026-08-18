import type { InvoiceEmailConfiguration } from "../config.js";
import type {
  JeffSubmissionView,
  PaymentRequestRevision,
  PaymentRequestView,
  PaymentWorkflowInput,
} from "../domain.js";
import { stableIdentifier } from "../identifiers.js";
import type { PaymentDependencies } from "./payment-activity-dependencies.js";

export const MISSING_ITEM_LABELS: Readonly<Record<string, string>> = {
  supplierName: "supplier name",
  paymentRecipientName: "payment recipient name",
  amount: "invoice amount",
  currency: "invoice currency",
  paymentReference: "payment reference",
  invoiceAttachment: "invoice file as a PDF or supported image attachment",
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
    : `\n\nWe still need: ${items.map(item => MISSING_ITEM_LABELS[item] ?? item).join(", ")}. Please reply in this conversation with all available details.`;
}

export function clarificationText(view: JeffSubmissionView): string {
  const questions = view.questions.map(item => item.question.trim()).filter(Boolean);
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
    async enqueueRequester(
      input: PaymentWorkflowInput,
      purpose: string,
      idempotencyKey: string,
      text: string,
    ): Promise<void> {
      const [request, revision] = await Promise.all([
        dependencies.gbrain.getPaymentRequest(input.paymentRequestId),
        dependencies.gbrain.getPaymentRequestRevision(input.paymentRequestId),
      ]);
      const delivery = requesterDelivery(
        request,
        revision,
        `Reference: ${input.paymentRequestId}\n\n${text}`,
      );
      await dependencies.gbrain.enqueueNotification({
        paymentRequestId: input.paymentRequestId,
        idempotencyKey,
        category: "requester_notification",
        purpose,
        destinationReference: delivery.destinationReference,
        payload: delivery.payload,
      });
    },

    async enqueueFinance(
      input: PaymentWorkflowInput,
      purpose: string,
      idempotencyKey: string,
      text: string,
    ): Promise<void> {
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
        },
      });
    },
  };
}

export type PaymentNotifications = ReturnType<typeof createPaymentNotifications>;

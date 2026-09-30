import type { InvoiceEmailConfiguration } from "../config.js";
import type {
  PaymentRequestRevision,
  PaymentRequestView,
  PaymentWorkflowInput,
} from "../domain.js";
import type { GmailAdapter } from "../gmail-adapter.js";
import { stableIdentifier, sha256 } from "../identifiers.js";
import {
  invoiceEmailClassificationSchema,
  type InvoiceEmailClassification,
  type InvoiceEmailClassifier,
  type ThreadRequestContext,
} from "../invoice-classifier.js";
import { invoiceLabel, invoicePartyLabel, paymentRequestStateLabel, providerLabel } from "../invoice-display.js";
import type { EmailMessage } from "../ports.js";
import {
  fetchLinkedInvoice,
  firstHttpsLink,
} from "../linked-invoice-fetcher.js";
import type { GBrainInvoiceClient } from "../service-clients.js";
import type {
  GmailNotificationWorkflowInput,
  PreparedGmailMessage,
} from "./contracts.js";
import type { PaymentNotifications } from "./payment-notifications.js";

const SUPPORTED_MEDIA_TYPES = new Set<PaymentWorkflowInput["mediaType"]>([
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/webp",
]);

interface IntakeDependencies {
  configuration: InvoiceEmailConfiguration;
  gmail: GmailAdapter;
  gbrain: GBrainInvoiceClient;
  classifier: InvoiceEmailClassifier;
  notifications: Pick<PaymentNotifications, "enqueueExplainedFinance" | "enqueueFinanceDocument">;
}

type ThreadRequest = { request: PaymentRequestView; revision: PaymentRequestRevision };
type ThreadClassification = Exclude<InvoiceEmailClassification, { kind: "payment_request" | "non_payment" }>;

const DRAFTED_STATES = new Set(["placed_for_payment", "awaiting_payment_status", "completed"]);
// Invoice Agent can take the sender's words in these states; after a draft,
// or once a human took over, people decide.
const REPLY_STATES = new Set([
  "received", "verifying", "ready_for_submission", "awaiting_invoice_agent",
  "awaiting_finance_review", "awaiting_requester",
]);

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function stringValues(value: unknown): readonly string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function includesRequesterReply(
  revision: PaymentRequestRevision,
  messageId: string,
): boolean {
  return stringValues(revision.data.requesterReplyReferences).includes(messageId);
}

function isMediaType(value: unknown): value is PaymentWorkflowInput["mediaType"] {
  return value === "text/plain" || SUPPORTED_MEDIA_TYPES.has(
    value as PaymentWorkflowInput["mediaType"],
  );
}

export function createIntakeActivities(dependencies: IntakeDependencies) {
  const saveText = async (messageId: string, purpose: string, text: string): Promise<string> => {
    const privateObjectId = stableIdentifier("private", "gmail", messageId, purpose);
    await dependencies.gbrain.savePrivateObject({
      privateObjectId,
      idempotencyKey: stableIdentifier("private_write", messageId, purpose),
      readerClientId: dependencies.configuration.invoiceAgentProcessorClientId,
      mediaType: "text/plain",
      bytes: Buffer.from(text, "utf8"),
    });
    return privateObjectId;
  };

  const workflowInputFromStoredRequest = (input: {
    request: PaymentRequestView;
    revision: PaymentRequestRevision;
    message: EmailMessage;
  }): PaymentWorkflowInput => {
    const privateObjectId = stringValue(input.revision.data.sourcePrivateObjectReference);
    const supplementalPrivateObjectId = stringValue(
      input.revision.data.supplementalPrivateObjectReference,
    );
    const mediaType = input.revision.data.mediaType;
    const duplicateFingerprint = stringValue(input.revision.data.duplicateFingerprint);
    if (
      !privateObjectId
      || !isMediaType(mediaType)
      || !duplicateFingerprint
      || !/^[a-f0-9]{64}$/.test(duplicateFingerprint)
    ) throw new Error("Stored Gmail intake cannot be resumed safely.");
    return {
      paymentRequestId: input.request.requestId,
      sourceChannel: "email",
      sourceConversationReference: input.request.sourceConversationReference,
      sourceMessageId: input.message.messageId,
      privateObjectId,
      ...(supplementalPrivateObjectId ? { supplementalPrivateObjectId } : {}),
      mediaType,
      // Only a source retrieval failure can delay initial handoff. Older
      // classifier findings must not restore a financial completeness check.
      missingItems: input.revision.data.linkedRetrievalRejected === true ? ["invoiceAttachment"] : [],
      duplicateFingerprint,
      businessTimeZone: dependencies.configuration.business.timeZone,
      businessHolidays: [...dependencies.configuration.business.holidays],
      statusPollMs: dependencies.configuration.limits.statusPollMs,
      reportingPollMs: dependencies.configuration.limits.reportingPollMs,
    };
  };

  // The marker's id predates routing to people; a rescan skips any marked message.
  const markMessageHandled = async (messageId: string, outcome = "non_payment"): Promise<void> => {
    const privateObjectId = stableIdentifier("private", "gmail_non_payment", messageId);
    await dependencies.gbrain.savePrivateObject({
      privateObjectId,
      idempotencyKey: stableIdentifier("private_write", privateObjectId),
      readerClientId: dependencies.configuration.invoiceAgentProcessorClientId,
      mediaType: "text/plain",
      bytes: Buffer.from(outcome, "utf8"),
    });
  };

  const threadRequestContext = async (
    { request, revision }: ThreadRequest,
    message: EmailMessage,
  ): Promise<ThreadRequestContext> => {
    const approved = stringValue(revision.data.approvedClarificationReference);
    const bank = stringValue(revision.data.selectedProvider);
    const inReplyTo = message.inReplyToInternetMessageId;
    return {
      requestId: request.requestId,
      invoice: invoiceLabel(request.requestId, revision.data.facts),
      supplier: invoicePartyLabel(revision.data.facts, request.senderContact.email),
      status: paymentRequestStateLabel(request.state),
      bankDraft: DRAFTED_STATES.has(request.state) ? `${bank ? providerLabel(bank) : "Bank"} draft created` : "none",
      questionsWeAsked: request.state === "awaiting_requester" && approved
        ? (await dependencies.gbrain.loadPrivateObject(approved, 5_000)).toString("utf8")
        : null,
      repliesToOurEmail: Boolean(inReplyTo
        && stringValues(revision.data.outboundInternetMessageReferences).includes(inReplyTo)),
    };
  };

  // The model may decide differently on a retry, so its first decision is
  // stored before anything acts on it.
  const classifyOnce = async (
    message: EmailMessage,
    guardedLinkAvailable: boolean,
    open: readonly ThreadRequest[],
  ): Promise<InvoiceEmailClassification> => {
    const privateObjectId = stableIdentifier("private", "gmail_routing", message.messageId);
    if (await dependencies.gbrain.findPrivateObject(privateObjectId)) {
      return invoiceEmailClassificationSchema.parse(JSON.parse(
        (await dependencies.gbrain.loadPrivateObject(privateObjectId)).toString("utf8"),
      ));
    }
    const classification = await dependencies.classifier.classify({
      message,
      guardedLinkAvailable,
      maxInvoices: dependencies.configuration.limits.maxInvoicesPerMessage,
      threadRequests: await Promise.all(open.map(item => threadRequestContext(item, message))),
    });
    await dependencies.gbrain.savePrivateObject({
      privateObjectId,
      idempotencyKey: stableIdentifier("private_write", privateObjectId),
      readerClientId: dependencies.configuration.gbrain.clientId,
      mediaType: "text/plain",
      bytes: Buffer.from(JSON.stringify(classification), "utf8"),
    });
    return classification;
  };

  const saveReplyAttachment = async (message: EmailMessage, index: number) => {
    const attachment = message.attachments[index];
    if (
      !attachment
      || !SUPPORTED_MEDIA_TYPES.has(attachment.mediaType as PaymentWorkflowInput["mediaType"])
      || attachment.size > dependencies.configuration.limits.maxAttachmentBytes
    ) throw new Error("Reply attachment is unsupported.");
    const privateObjectId = stableIdentifier("private", "gmail_reply_attachment", message.messageId, String(index));
    const mediaType = attachment.mediaType as PaymentWorkflowInput["mediaType"];
    if (!await dependencies.gbrain.findPrivateObject(privateObjectId)) {
      await dependencies.gbrain.savePrivateObject({
        privateObjectId,
        idempotencyKey: stableIdentifier("private_write", privateObjectId),
        readerClientId: dependencies.configuration.invoiceAgentProcessorClientId,
        mediaType,
        bytes: await dependencies.gmail.loadAttachment(message.messageId, attachment.attachmentId),
      });
    }
    return { privateObjectId, mediaType };
  };

  const firstSupportedAttachment = (message: EmailMessage): number => message.attachments.findIndex(attachment => (
    SUPPORTED_MEDIA_TYPES.has(attachment.mediaType as PaymentWorkflowInput["mediaType"])
    && attachment.size <= dependencies.configuration.limits.maxAttachmentBytes
  ));

  const replyTo = async (
    message: EmailMessage,
    target: ThreadRequest,
    attachmentIndex: number,
    replacesInvoice: boolean,
  ): Promise<PreparedGmailMessage> => {
    const hasText = Boolean(message.plainText.trim());
    if (!hasText && attachmentIndex < 0) return { kind: "ignored" };
    const file = attachmentIndex >= 0 ? await saveReplyAttachment(message, attachmentIndex) : undefined;
    const supplementalReplyObjectId = file && hasText
      ? await saveText(message.messageId, "reply_text", message.plainText)
      : undefined;
    return {
      kind: "reply",
      paymentRequestIds: [target.request.requestId],
      reply: {
        idempotencyKey: stableIdentifier("reply", message.messageId),
        messageId: message.messageId,
        privateObjectId: file?.privateObjectId ?? await saveText(message.messageId, "reply", message.plainText),
        receivedAt: message.sentAt,
        channel: "email",
        mediaType: file?.mediaType ?? "text/plain",
        ...(supplementalReplyObjectId ? { supplementalPrivateObjectId: supplementalReplyObjectId } : {}),
        ...(replacesInvoice ? { replacesInvoice: true } : {}),
        actorReference: stableIdentifier("email_sender", message.messageId),
        conversationReference: message.threadId,
        internetMessageReference: message.internetMessageId,
      },
    };
  };

  // An email Jeff must not act on goes to people with its file: an unclear
  // one, a reply after a draft, or a corrected invoice that a draft already uses.
  const routeThreadMessage = async (
    message: EmailMessage,
    classification: ThreadClassification,
    open: readonly ThreadRequest[],
  ): Promise<PreparedGmailMessage> => {
    const target = open.find(item => item.request.requestId === classification.paymentRequestId);
    if (target && classification.kind !== "unclear" && REPLY_STATES.has(target.request.state)) {
      return classification.kind === "corrected_invoice"
        ? await replyTo(message, target, classification.correctedAttachmentIndex ?? -1, true)
        : await replyTo(message, target, firstSupportedAttachment(message), false);
    }
    const about = target ?? open[0];
    if (!about) throw new Error("A thread email has no open request to attach to.");
    const { request, revision } = about;
    const label = invoiceLabel(request.requestId, revision.data.facts);
    const bank = stringValue(revision.data.selectedProvider);
    const drafted = DRAFTED_STATES.has(request.state);
    const fileIndex = classification.kind === "corrected_invoice" && classification.correctedAttachmentIndex !== null
      ? classification.correctedAttachmentIndex
      : firstSupportedAttachment(message);
    if (fileIndex >= 0) {
      const file = await saveReplyAttachment(message, fileIndex);
      await dependencies.notifications.enqueueFinanceDocument(
        { paymentRequestId: request.requestId, ...file },
        `${label}: file from the supplier's latest email.`,
      );
    }
    const whatHappened = classification.kind === "corrected_invoice"
      ? `The supplier emailed a corrected version of this invoice after the ${bank ? providerLabel(bank) : "bank"} draft was created.`
      : classification.kind === "reply"
        ? `The supplier replied by email ${drafted ? "after the draft was created" : "after Jeff stopped processing this invoice"}.`
        : "The supplier emailed in this invoice's thread, and Jeff cannot tell whether it answers our questions, corrects the invoice or starts a new one.";
    await dependencies.notifications.enqueueExplainedFinance(
      { paymentRequestId: request.requestId },
      "supplier_email",
      stableIdentifier("notify", message.messageId, "supplier_email"),
      `${label} — ${invoicePartyLabel(revision.data.facts, request.senderContact.email)}`,
      {
        whatHappened: `${whatHappened} Summary of the email: ${classification.safeSummary}`,
        nextStep: classification.kind === "corrected_invoice"
          ? "Jeff changed nothing. Compare the corrected file with the draft in the bank and decide whether the draft must be replaced."
          : "Jeff changed nothing. Read the email and handle it by hand.",
      },
      `${label}: the supplier sent an email Jeff did not act on. Summary: ${classification.safeSummary}`,
    );
    await markMessageHandled(message.messageId, "routed_to_finance");
    return { kind: "ignored" };
  };

  return {
    async discoverGmailMessages(
      notification?: GmailNotificationWorkflowInput,
    ): Promise<readonly string[]> {
      void notification;
      return await dependencies.gmail.listRecentMessageIds();
    },

    async prepareGmailMessage(messageId: string): Promise<PreparedGmailMessage> {
      const nonPaymentMarkerId = stableIdentifier("private", "gmail_non_payment", messageId);
      if (await dependencies.gbrain.findPrivateObject(nonPaymentMarkerId)) {
        return { kind: "ignored" };
      }
      const message = await dependencies.gmail.loadMessage(messageId);
      const directRequests = await dependencies.gbrain.listPaymentRequests({
        sourceChannel: "email",
        sourceConversationReference: message.threadId,
        openOnly: false,
        limit: 100,
      });
      const direct = await Promise.all(directRequests.map(async request => ({
        request,
        revision: await dependencies.gbrain.getPaymentRequestRevision(request.requestId),
      })));
      const sourceRequests = direct.filter(
        item => item.revision.data.sourceMessageReference === message.messageId,
      );
      if (sourceRequests.length > 0) {
        const expectedBatchSize = sourceRequests.reduce((maximum, item) => {
          const value = item.revision.data.batchSize;
          return typeof value === "number" && Number.isInteger(value)
            ? Math.max(maximum, value)
            : maximum;
        }, 1);
        if (sourceRequests.length >= expectedBatchSize) {
          const recoverable = sourceRequests.filter(
            item => item.request.state === "verifying" && item.request.submissionId === null,
          );
          return recoverable.length === 0
            ? { kind: "ignored" }
            : {
                kind: "payment_requests",
                requests: recoverable.map(item => workflowInputFromStoredRequest({
                  ...item,
                  message,
                })),
              };
        }
      }
      if (direct.some(item => includesRequesterReply(item.revision, message.messageId))) {
        return { kind: "ignored" };
      }
      if (message.attachments.length > dependencies.configuration.limits.maxAttachmentsPerMessage) {
        throw new Error("Gmail message has too many attachments.");
      }
      const open = direct.filter(item => item.request.terminalOutcome === null);
      const link = dependencies.configuration.features.linkedInvoiceFetch
        ? firstHttpsLink(message.plainText)
        : undefined;
      const classification = await classifyOnce(message, link !== undefined, open);
      if (classification.kind === "non_payment") {
        await markMessageHandled(message.messageId);
        return { kind: "ignored" };
      }
      if (classification.kind !== "payment_request") {
        return await routeThreadMessage(message, classification, open);
      }

      const supplementalPrivateObjectId = message.plainText.trim()
        ? await saveText(message.messageId, "body", message.plainText)
        : undefined;
      const batchReference = classification.invoices.length > 1
        ? stableIdentifier("batch", message.messageId)
        : undefined;
      const requests: PaymentWorkflowInput[] = [];
      for (const [index, candidate] of classification.invoices.entries()) {
        const missingItems: string[] = [];
        let contentSha256: string;
        let mediaType: PaymentWorkflowInput["mediaType"];
        let privateObjectId: string;
        let linkedRetrievalRejected = false;
        if (candidate.source === "body") {
          if (!supplementalPrivateObjectId) throw new Error("Body invoice has no text.");
          contentSha256 = sha256(Buffer.from(message.plainText, "utf8"));
          mediaType = "text/plain";
          privateObjectId = supplementalPrivateObjectId;
        } else if (candidate.source === "attachment") {
          const attachmentIndex = candidate.attachmentIndex;
          const attachment = attachmentIndex === null
            ? undefined
            : message.attachments[attachmentIndex];
          if (
            !attachment
            || !SUPPORTED_MEDIA_TYPES.has(attachment.mediaType as PaymentWorkflowInput["mediaType"])
            || attachment.size > dependencies.configuration.limits.maxAttachmentBytes
          ) throw new Error("Invoice attachment is unsupported.");
          privateObjectId = stableIdentifier("private", "gmail", message.messageId, "attachment", String(attachmentIndex));
          const existing = await dependencies.gbrain.findPrivateObject(privateObjectId);
          if (existing) {
            if (!isMediaType(existing.mediaType) || existing.mediaType === "text/plain") {
              throw new Error("Stored invoice attachment is unsupported.");
            }
            mediaType = existing.mediaType;
            contentSha256 = existing.contentSha256;
          } else {
            const bytes = await dependencies.gmail.loadAttachment(
              message.messageId,
              attachment.attachmentId,
            );
            mediaType = attachment.mediaType as PaymentWorkflowInput["mediaType"];
            contentSha256 = sha256(bytes);
            await dependencies.gbrain.savePrivateObject({
              privateObjectId,
              idempotencyKey: stableIdentifier("private_write", message.messageId, "attachment", String(attachmentIndex)),
              readerClientId: dependencies.configuration.invoiceAgentProcessorClientId,
              mediaType,
              bytes,
            });
          }
        } else {
          if (!link) throw new Error("Linked invoice URL is unavailable.");
          privateObjectId = stableIdentifier("private", "gmail", message.messageId, "linked", String(index));
          const existing = await dependencies.gbrain.findPrivateObject(privateObjectId);
          if (existing) {
            if (!isMediaType(existing.mediaType) || existing.mediaType === "text/plain") {
              throw new Error("Stored linked invoice is unsupported.");
            }
            mediaType = existing.mediaType;
            contentSha256 = existing.contentSha256;
          } else {
            try {
              const linked = await fetchLinkedInvoice({
                url: link,
                maxBytes: dependencies.configuration.limits.maxAttachmentBytes,
                timeoutMs: dependencies.configuration.gbrain.timeoutMs,
              });
              mediaType = linked.mediaType as PaymentWorkflowInput["mediaType"];
              if (!SUPPORTED_MEDIA_TYPES.has(mediaType)) throw new Error("Linked invoice media type is unsupported.");
              contentSha256 = sha256(linked.bytes);
              await dependencies.gbrain.savePrivateObject({
                privateObjectId,
                idempotencyKey: stableIdentifier("private_write", message.messageId, "linked", String(index)),
                readerClientId: dependencies.configuration.invoiceAgentProcessorClientId,
                mediaType,
                bytes: linked.bytes,
              });
            } catch {
              if (!supplementalPrivateObjectId) {
                throw new Error("Rejected linked invoice has no source message text.");
              }
              privateObjectId = supplementalPrivateObjectId;
              mediaType = "text/plain";
              contentSha256 = sha256(Buffer.from(message.plainText, "utf8"));
              linkedRetrievalRejected = true;
              if (!missingItems.includes("invoiceAttachment")) {
                missingItems.push("invoiceAttachment");
              }
            }
          }
        }

        const paymentRequestId = stableIdentifier("payment_request", message.messageId, String(index));
        const sourceRequestKey = stableIdentifier("gmail_source", message.messageId, String(index));
        const duplicateFingerprint = sha256(JSON.stringify({
          content: contentSha256,
          facts: candidate.facts,
        }));
        const resolved = await dependencies.gbrain.resolvePaymentRequest({
          requestId: paymentRequestId,
          sourceRequestKey,
          sourceChannel: "email",
          sourceConversationReference: message.threadId,
          ...(batchReference ? { batchReference } : {}),
          senderContact: {
            email: message.sender,
            ...(message.replyTo ? { replyTo: message.replyTo } : {}),
          },
          state: "verifying",
          missingItems,
          idempotencyKey: stableIdentifier("request_create", message.messageId, String(index)),
          revision: {
            schemaVersion: "1",
            sourceMessageReference: message.messageId,
            sourceInternetMessageReference: message.internetMessageId,
            sourceSubject: message.subject,
            sourcePrivateObjectReference: privateObjectId,
            ...(supplementalPrivateObjectId && supplementalPrivateObjectId !== privateObjectId
              ? { supplementalPrivateObjectReference: supplementalPrivateObjectId }
              : {}),
            mediaType,
            batchSize: classification.invoices.length,
            batchIndex: index,
            duplicateFingerprint,
            facts: candidate.facts,
            safeSummary: classification.safeSummary,
            ...(linkedRetrievalRejected ? { linkedRetrievalRejected: true } : {}),
          },
        });
        requests.push({
          paymentRequestId: resolved.paymentRequest.requestId,
          sourceChannel: "email",
          sourceConversationReference: message.threadId,
          sourceMessageId: message.messageId,
          privateObjectId,
          ...(supplementalPrivateObjectId && supplementalPrivateObjectId !== privateObjectId
            ? { supplementalPrivateObjectId }
            : {}),
          mediaType,
          missingItems,
          duplicateFingerprint,
          businessTimeZone: dependencies.configuration.business.timeZone,
          businessHolidays: [...dependencies.configuration.business.holidays],
          statusPollMs: dependencies.configuration.limits.statusPollMs,
          reportingPollMs: dependencies.configuration.limits.reportingPollMs,
        });
      }
      return { kind: "payment_requests", requests };
    },
  };
}

export type IntakeActivities = ReturnType<typeof createIntakeActivities>;

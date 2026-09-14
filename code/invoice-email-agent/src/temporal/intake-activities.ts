import type { InvoiceEmailConfiguration } from "../config.js";
import type {
  PaymentRequestRevision,
  PaymentRequestView,
  PaymentWorkflowInput,
} from "../domain.js";
import type { GmailAdapter } from "../gmail-adapter.js";
import { stableIdentifier, sha256 } from "../identifiers.js";
import type { InvoiceEmailClassifier } from "../invoice-classifier.js";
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
}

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

function nextWeeklySummaryAt(input: {
  now: Date;
  weekday: number;
  hour: number;
  timeZone: string;
}): string {
  const weekdayNames = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  const target = weekdayNames[input.weekday - 1];
  for (let minutes = 1; minutes <= 8 * 24 * 60; minutes += 1) {
    const candidate = new Date(input.now.getTime() + minutes * 60_000);
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: input.timeZone,
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(candidate);
    const read = (type: string): string => parts.find(part => part.type === type)?.value ?? "";
    if (
      read("weekday") === target
      && Number(read("hour")) === input.hour
      && Number(read("minute")) === 0
    ) {
      candidate.setUTCSeconds(0, 0);
      return candidate.toISOString();
    }
  }
  throw new Error("Could not calculate weekly summary occurrence.");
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

  const markNonPaymentProcessed = async (messageId: string): Promise<void> => {
    const privateObjectId = stableIdentifier("private", "gmail_non_payment", messageId);
    await dependencies.gbrain.savePrivateObject({
      privateObjectId,
      idempotencyKey: stableIdentifier("private_write", privateObjectId),
      readerClientId: dependencies.configuration.invoiceAgentProcessorClientId,
      mediaType: "text/plain",
      bytes: Buffer.from("non_payment", "utf8"),
    });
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
      const directReplyAlreadyApplied = direct.some(
        item => includesRequesterReply(item.revision, message.messageId),
      );
      let awaitingWithRevisions = direct
        .filter(item => item.request.state === "awaiting_requester");
      if (awaitingWithRevisions.length > 1) {
        const replyReference = message.inReplyToInternetMessageId;
        const byReply = replyReference
          ? awaitingWithRevisions.filter(item => stringValues(
              item.revision.data.outboundInternetMessageReferences,
            ).includes(replyReference))
          : [];
        const byRequestId = awaitingWithRevisions.filter(
          item => message.plainText.includes(item.request.requestId),
        );
        const selected = byReply.length === 1 ? byReply : byRequestId;
        if (selected.length !== 1) return { kind: "ignored" };
        awaitingWithRevisions = selected;
      }
      awaitingWithRevisions = awaitingWithRevisions.filter(
        item => !includesRequesterReply(item.revision, message.messageId),
      );
      let awaiting = awaitingWithRevisions
        .map(item => item.request)
        .slice(0, dependencies.configuration.limits.maxInvoicesPerMessage);
      if (awaiting.length === 0 && directReplyAlreadyApplied) return { kind: "ignored" };
      if (awaiting.length === 0) {
        const candidates = await dependencies.gbrain.listPaymentRequests({
          states: ["awaiting_requester"],
          openOnly: true,
          limit: 50,
        });
        const revisions = await Promise.all(candidates.map(async request => ({
          request,
          revision: await dependencies.gbrain.getPaymentRequestRevision(request.requestId),
        })));
        const globalReplyAlreadyApplied = revisions.some(
          item => includesRequesterReply(item.revision, message.messageId),
        );
        awaiting = revisions
          .filter(item => (
            item.revision.data.contractorConversationReference === message.threadId
            && !includesRequesterReply(item.revision, message.messageId)
          ))
          .map(item => item.request)
          .slice(0, dependencies.configuration.limits.maxInvoicesPerMessage);
        if (awaiting.length === 0 && globalReplyAlreadyApplied) return { kind: "ignored" };
      }
      if (awaiting.length > 0) {
        if (message.attachments.length > dependencies.configuration.limits.maxAttachmentsPerMessage) {
          throw new Error("Gmail reply has too many attachments.");
        }
        const attachmentIndex = message.attachments.findIndex(attachment => (
          SUPPORTED_MEDIA_TYPES.has(
            attachment.mediaType as PaymentWorkflowInput["mediaType"],
          )
          && attachment.size <= dependencies.configuration.limits.maxAttachmentBytes
        ));
        const attachment = attachmentIndex >= 0
          ? message.attachments[attachmentIndex]
          : undefined;
        if (!message.plainText.trim() && !attachment) return { kind: "ignored" };
        let privateObjectId: string;
        let mediaType: PaymentWorkflowInput["mediaType"];
        let supplementalReplyObjectId: string | undefined;
        if (attachment) {
          const bytes = await dependencies.gmail.loadAttachment(
            message.messageId,
            attachment.attachmentId,
          );
          privateObjectId = stableIdentifier(
            "private",
            "gmail_reply_attachment",
            message.messageId,
            String(attachmentIndex),
          );
          mediaType = attachment.mediaType as PaymentWorkflowInput["mediaType"];
          await dependencies.gbrain.savePrivateObject({
            privateObjectId,
            idempotencyKey: stableIdentifier("private_write", privateObjectId),
            readerClientId: dependencies.configuration.invoiceAgentProcessorClientId,
            mediaType,
            bytes,
          });
          supplementalReplyObjectId = message.plainText.trim()
            ? await saveText(message.messageId, "reply_text", message.plainText)
            : undefined;
        } else {
          privateObjectId = await saveText(message.messageId, "reply", message.plainText);
          mediaType = "text/plain";
        }
        return {
          kind: "reply",
          paymentRequestIds: awaiting.map(request => request.requestId),
          reply: {
            idempotencyKey: stableIdentifier("reply", message.messageId),
            messageId: message.messageId,
            privateObjectId,
            receivedAt: message.sentAt,
            channel: "email",
            mediaType,
            ...(supplementalReplyObjectId
              ? { supplementalPrivateObjectId: supplementalReplyObjectId }
              : {}),
            actorReference: stableIdentifier("email_sender", message.messageId),
            conversationReference: message.threadId,
            internetMessageReference: message.internetMessageId,
          },
        };
      }

      if (message.attachments.length > dependencies.configuration.limits.maxAttachmentsPerMessage) {
        throw new Error("Gmail message has too many attachments.");
      }
      const link = dependencies.configuration.features.linkedInvoiceFetch
        ? firstHttpsLink(message.plainText)
        : undefined;
      const classification = await dependencies.classifier.classify({
        message,
        guardedLinkAvailable: link !== undefined,
        maxInvoices: dependencies.configuration.limits.maxInvoicesPerMessage,
      });
      if (classification.kind === "non_payment") {
        const senderDomain = message.sender.split("@")[1] ?? "unknown";
        await dependencies.gbrain.createSchedule({
          occurrenceId: stableIdentifier("non_payment", message.messageId),
          idempotencyKey: stableIdentifier("schedule", "non_payment", message.messageId),
          kind: "weekly_non_payment_summary",
          dueAt: nextWeeklySummaryAt({
            now: new Date(),
            weekday: dependencies.configuration.schedules.weeklySummaryWeekday,
            hour: dependencies.configuration.schedules.dailyDigestHour,
            timeZone: dependencies.configuration.business.timeZone,
          }),
          businessCalendarKey: stableIdentifier(
            "calendar",
            dependencies.configuration.business.timeZone,
          ),
          payload: {
            sourceMessageReference: message.messageId,
            sourceConversationReference: message.threadId,
            senderDomain,
            receivedAt: message.sentAt,
          },
        });
        await markNonPaymentProcessed(message.messageId);
        return { kind: "ignored" };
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

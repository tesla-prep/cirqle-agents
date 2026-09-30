import type {
  JeffSubmissionView,
  PaymentWorkflowInput,
  RequesterReplySignal,
} from "../domain.js";
import { stableIdentifier } from "../identifiers.js";
import { invoiceLabel, invoicePartyLabel, paymentRequestStateLabel, providerLabel } from "../invoice-display.js";
import type {
  PaymentActor,
  PaymentDependencies,
} from "./payment-activity-dependencies.js";
import {
  type PaymentNotifications,
} from "./payment-notifications.js";
import {
  recentStringList,
  type PaymentProjection,
  workflowSafeView,
} from "./payment-projection.js";

function requesterActor(reply: RequesterReplySignal): PaymentActor {
  return reply.channel === "email"
    ? {
        kind: "email_sender",
        reference: reply.actorReference,
        channel: "email",
      }
    : {
        kind: reply.internalCorrection ? "finance_approver" : "telegram_employee",
        reference: reply.actorReference,
        channel: "telegram",
      };
}

export function createPaymentRequesterActivities(
  dependencies: PaymentDependencies,
  notifications: PaymentNotifications,
  projection: PaymentProjection,
) {
  const supplementalText = async (
    input: PaymentWorkflowInput,
  ): Promise<string | undefined> => {
    if (!input.supplementalPrivateObjectId) return undefined;
    return (await dependencies.gbrain.loadPrivateObject(
      input.supplementalPrivateObjectId,
      20_000,
    )).toString("utf8").slice(0, 20_000);
  };

  const submitInvoice = async (input: {
    workflow: PaymentWorkflowInput;
    submissionId: string;
    paymentRequestRevision: number;
    privateObjectId: string;
    mediaType: PaymentWorkflowInput["mediaType"];
    supplementalText?: string;
  }): Promise<JeffSubmissionView> => await dependencies.invoiceAgent.submit(
    input.submissionId,
    {
      schemaVersion: "1",
      paymentRequestId: input.workflow.paymentRequestId,
      paymentRequestRevision: input.paymentRequestRevision,
      idempotencyKey: stableIdentifier("invoice_submit", input.workflow.paymentRequestId),
      source: {
        kind: "private_object",
        privateObjectId: input.privateObjectId,
        mediaType: input.mediaType,
        ...(input.supplementalText ? { supplementalText: input.supplementalText } : {}),
      },
      ...(input.workflow.requestedProvider ? { provider: input.workflow.requestedProvider } : {}),
    },
  );

  return {
    async initializePaymentRequest(input: PaymentWorkflowInput): Promise<JeffSubmissionView> {
      await dependencies.gbrain.registerStatusCallback({
        processorClientId: dependencies.configuration.invoiceAgentProcessorClientId,
        callbackReference: stableIdentifier("callback", dependencies.configuration.callback.publicUrl),
        signingKeyReference: dependencies.configuration.callback.signingKeyReference,
        enabled: true,
      });
      const proposedSubmissionId = stableIdentifier("submission", input.paymentRequestId);
      const resolved = await dependencies.gbrain.resolveSubmission({
        submissionId: proposedSubmissionId,
        callerRequestReference: input.paymentRequestId,
        paymentRequestReference: input.paymentRequestId,
        processorClientId: dependencies.configuration.invoiceAgentProcessorClientId,
        duplicateFingerprint: input.duplicateFingerprint,
        idempotencyKey: stableIdentifier("submission_resolve", input.paymentRequestId),
        revision: {
          schemaVersion: "1",
          callerClientId: dependencies.configuration.invoiceAgent.clientId,
          sourcePrivateObjectReference: input.privateObjectId,
        },
      });
      const submissionId = resolved.submission.submissionId;
      if (resolved.duplicate) {
        // The same invoice is already in progress. A second open request would
        // post a second card and leave people unsure which invoice they mean,
        // so this one closes and finance hears about the resend once.
        const original = await dependencies.invoiceAgent.status(submissionId);
        const [originalRequest, originalRevision] = await Promise.all([
          dependencies.gbrain.getPaymentRequest(original.paymentRequestId),
          dependencies.gbrain.getPaymentRequestRevision(original.paymentRequestId),
        ]);
        const label = invoiceLabel(original.paymentRequestId, originalRevision.data.facts);
        await notifications.enqueueExplainedFinance(input, "duplicate_invoice",
          stableIdentifier("notify", input.paymentRequestId, "duplicate"),
          `${label} — ${invoicePartyLabel(originalRevision.data.facts, originalRequest.senderContact.email)}`,
          {
            whatHappened: `This invoice arrived again. Jeff already has it; its status is "${paymentRequestStateLabel(originalRequest.state)}".`,
            ...(input.requestedProvider ? {
              instructionApplied: "no" as const,
              nextStep: `To use ${providerLabel(input.requestedProvider)}, reply to Jeff's earlier message about this invoice.`,
            } : { nextStep: "Nothing is needed; Jeff keeps working on the invoice already in progress." }),
          },
          `${label}: this invoice arrived again. Jeff keeps working on the one already in progress.`);
        return await projection.project(
          input,
          { ...original, state: "cancelled", nextAction: "none", missingItems: [], questions: [], providerOptions: [], duplicate: true },
          { reason: "duplicate_resolved", downstreamSubmitted: true },
        );
      }
      // Only a new invoice gets a receipt; the projection posts the document to
      // finance together with the first decision it needs.
      await notifications.enqueueRequester(
        input,
        "receipt",
        stableIdentifier("notify", input.paymentRequestId, "receipt"),
        `Hi,\n\nWe received your invoice and will process it within five business days.\n\nCIRQLE Finance`,
      );
      if (!resolved.created && resolved.submission.state !== "received") {
        return await projection.project(
          input,
          await dependencies.invoiceAgent.status(submissionId),
          { reason: "initialization_resumed", downstreamSubmitted: true },
        );
      }
      // This is a missing source file, not a judgment about invoice fields.
      if (input.missingItems.includes("invoiceAttachment")) {
        const view: JeffSubmissionView = {
          schemaVersion: "1",
          submissionId,
          paymentRequestId: input.paymentRequestId,
          revision: resolved.submission.revision,
          state: "received",
          nextAction: "requester_clarification",
          missingItems: ["invoiceAttachment"],
          questions: [{
            field: "invoiceAttachment",
            question: "The invoice file could not be retrieved. Please attach it as a PDF or supported image.",
          }],
          providerOptions: [],
          messages: [],
          duplicate: false,
        };
        return await projection.project(input, view, {
          reason: "invoice_source_unavailable",
          downstreamSubmitted: false,
          actor: {
            kind: "service",
            reference: dependencies.configuration.gbrain.clientId,
            channel: "internal",
          },
        });
      }
      const ready = await projection.markReadyForSubmission(input, "initial", {
        kind: "service",
        reference: dependencies.configuration.gbrain.clientId,
        channel: "internal",
      });
      const initialSupplementalText = await supplementalText(input);
      const view = await submitInvoice({
        workflow: input,
        submissionId,
        paymentRequestRevision: ready.revision,
        privateObjectId: input.privateObjectId,
        mediaType: input.mediaType,
        ...(initialSupplementalText ? { supplementalText: initialSupplementalText } : {}),
      });
      return await projection.project(input, view, {
        reason: "initialized",
        downstreamSubmitted: true,
      });
    },

    async answerRequester(
      input: PaymentWorkflowInput,
      submissionId: string,
      expectedRevision: number,
      reply: RequesterReplySignal,
    ): Promise<JeffSubmissionView> {
      const currentRevision = await dependencies.gbrain.getPaymentRequestRevision(
        input.paymentRequestId,
      );
      if (recentStringList(currentRevision.data.requesterReplyReferences).includes(reply.messageId)) {
        return workflowSafeView(await dependencies.invoiceAgent.status(submissionId));
      }
      const textObjectId = reply.mediaType === "text/plain"
        ? reply.privateObjectId
        : reply.supplementalPrivateObjectId;
      const text = textObjectId
        ? (await dependencies.gbrain.loadPrivateObject(textObjectId, 5_000)).toString("utf8")
        : "";
      const actor = requesterActor(reply);
      let view: JeffSubmissionView;
      if (currentRevision.data.downstreamSubmitted === false) {
        if (input.missingItems.includes("invoiceAttachment") && reply.mediaType === "text/plain") {
          return await projection.project(input, {
            schemaVersion: "1",
            submissionId,
            paymentRequestId: input.paymentRequestId,
            revision: expectedRevision,
            state: "received",
            nextAction: "requester_clarification",
            missingItems: ["invoiceAttachment"],
            questions: [{
              field: "invoiceAttachment",
              question: "Please attach the invoice as a PDF or supported image.",
            }],
            providerOptions: [],
            messages: [],
            duplicate: false,
          }, {
            reason: "linked_invoice_attachment_still_missing",
            actor,
            requesterReplyReference: reply.messageId,
            ...(!reply.internalCorrection ? { requesterChannel: reply.channel } : {}),
            ...(!reply.internalCorrection && reply.conversationReference
              ? { requesterConversationReference: reply.conversationReference }
              : {}),
            ...(!reply.internalCorrection && reply.internetMessageReference
              ? { requesterInternetMessageReference: reply.internetMessageReference }
              : {}),
            downstreamSubmitted: false,
          });
        }
        const ready = await projection.markReadyForSubmission(input, reply.messageId, actor);
        if (reply.mediaType !== "text/plain") {
          await notifications.enqueueFinanceDocument({
            paymentRequestId: input.paymentRequestId,
            privateObjectId: reply.privateObjectId,
            mediaType: reply.mediaType,
          });
          view = await submitInvoice({
            workflow: input,
            submissionId,
            paymentRequestRevision: ready.revision,
            privateObjectId: reply.privateObjectId,
            mediaType: reply.mediaType,
            ...(text ? { supplementalText: text.slice(0, 20_000) } : {}),
          });
        } else if (input.mediaType === "text/plain") {
          const original = (await dependencies.gbrain.loadPrivateObject(
            input.privateObjectId,
            100_000,
          )).toString("utf8");
          const combined = [
            "Original invoice request (untrusted):",
            original.slice(0, 90_000),
            "Requester follow-up (untrusted):",
            text,
          ].join("\n\n");
          const privateObjectId = stableIdentifier(
            "private",
            "requester_combined",
            input.paymentRequestId,
            reply.messageId,
          );
          await dependencies.gbrain.savePrivateObject({
            privateObjectId,
            idempotencyKey: stableIdentifier("private_write", privateObjectId),
            readerClientId: dependencies.configuration.invoiceAgentProcessorClientId,
            mediaType: "text/plain",
            bytes: Buffer.from(combined, "utf8"),
          });
          view = await submitInvoice({
            workflow: input,
            submissionId,
            paymentRequestRevision: ready.revision,
            privateObjectId,
            mediaType: "text/plain",
          });
        } else {
          const originalSupplemental = await supplementalText(input);
          view = await submitInvoice({
            workflow: input,
            submissionId,
            paymentRequestRevision: ready.revision,
            privateObjectId: input.privateObjectId,
            mediaType: input.mediaType,
            supplementalText: [originalSupplemental, text]
              .filter((value): value is string => Boolean(value))
              .join("\n\n")
              .slice(0, 20_000),
          });
        }
      } else {
        const corrected = reply.replacesInvoice === true && reply.mediaType !== "text/plain";
        if (!text && !corrected) throw new Error("A downstream clarification requires text.");
        if (reply.channel === "email" && !reply.internalCorrection) {
          const request = await dependencies.gbrain.getPaymentRequest(input.paymentRequestId);
          const label = invoiceLabel(input.paymentRequestId, currentRevision.data.facts);
          if (corrected) {
            await notifications.enqueueFinanceDocument(
              { paymentRequestId: input.paymentRequestId, privateObjectId: reply.privateObjectId, mediaType: reply.mediaType },
              `${label}: corrected invoice from the supplier.`,
            );
          }
          await notifications.enqueueExplainedFinance(input, "supplier_email",
            stableIdentifier("notify", reply.messageId, "supplier_email"),
            `${label} — ${invoicePartyLabel(currentRevision.data.facts, request.senderContact.email)}`,
            {
              whatHappened: corrected
                ? "The supplier emailed a corrected version of this invoice."
                : "The supplier replied by email.",
              nextStep: "Invoice Agent is checking the invoice again; Jeff will post the result here.",
            },
            `${label}: the supplier ${corrected ? "sent a corrected invoice" : "replied"}; Invoice Agent is checking the invoice again.`);
        }
        view = await dependencies.invoiceAgent.answer(submissionId, {
          schemaVersion: "1",
          expectedRevision,
          idempotencyKey: reply.idempotencyKey,
          text: text || (reply.internalCorrection ? "Finance sent a corrected invoice." : "The sender sent a corrected invoice."),
          ...(corrected
            ? { source: { kind: "private_object", privateObjectId: reply.privateObjectId, mediaType: reply.mediaType } }
            : {}),
        });
      }
      return await projection.project(input, view, {
        reason: reply.internalCorrection ? "finance_correction" : "requester_reply",
        actor,
        ...((currentRevision.data.downstreamSubmitted === false || reply.replacesInvoice) && reply.mediaType !== "text/plain"
          ? { invoiceSource: { privateObjectId: reply.privateObjectId, mediaType: reply.mediaType } }
          : {}),
        requesterReplyReference: reply.messageId,
        ...(!reply.internalCorrection ? { requesterChannel: reply.channel } : {}),
        ...(!reply.internalCorrection && reply.conversationReference
          ? { requesterConversationReference: reply.conversationReference }
          : {}),
        ...(!reply.internalCorrection && reply.internetMessageReference
          ? { requesterInternetMessageReference: reply.internetMessageReference }
          : {}),
        downstreamSubmitted: true,
      });
    },
  };
}

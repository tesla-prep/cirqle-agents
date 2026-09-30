import type {
  JeffSubmissionView,
  PaymentRequestRevision,
  PaymentRequestState,
  PaymentRequestView,
  PaymentWorkflowInput,
} from "../domain.js";
import {
  invoiceLabel,
  invoicePartyLabel,
  operatorReasonFact,
  providerLabel,
} from "../invoice-display.js";
import { stableIdentifier } from "../identifiers.js";
import type {
  PaymentActor,
  PaymentDependencies,
} from "./payment-activity-dependencies.js";
import {
  clarificationText,
  missingItemList,
  submittedInFinanceChat,
  type PaymentNotifications,
} from "./payment-notifications.js";

export { invoiceLabel } from "../invoice-display.js";

export function recentStringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string").slice(-49)
    : [];
}

export function workflowSafeView(view: JeffSubmissionView): JeffSubmissionView {
  return {
    schemaVersion: view.schemaVersion,
    submissionId: view.submissionId,
    paymentRequestId: view.paymentRequestId,
    revision: view.revision,
    state: view.state,
    nextAction: view.nextAction,
    missingItems: view.missingItems,
    questions: [],
    providerOptions: view.providerOptions,
    messages: [],
    duplicate: view.duplicate,
  };
}

function requestState(view: JeffSubmissionView): PaymentRequestState {
  if (view.state === "payment_sent") return "completed";
  if (view.state === "cancelled") return "cancelled";
  if (view.nextAction === "requester_clarification") return "awaiting_finance_review";
  if (view.nextAction === "finance_review") return "awaiting_finance_review";
  if (view.nextAction === "track_payment") return "placed_for_payment";
  if (view.nextAction === "operator") return "operator_required";
  return "awaiting_invoice_agent";
}

interface ProjectionOptions {
  reason: string;
  actor?: PaymentActor;
  requesterReplyReference?: string;
  requesterChannel?: "email" | "telegram";
  requesterConversationReference?: string;
  requesterInternetMessageReference?: string;
  downstreamSubmitted?: boolean;
  invoiceSource?: { privateObjectId: string; mediaType: PaymentWorkflowInput["mediaType"] };
}

// Jeff explains the blocker himself. If the model is unavailable the questions
// still have to reach people, so fall back to the raw list rather than nothing.
async function clarificationMessage(
  dependencies: PaymentDependencies,
  label: string,
  request: PaymentRequestView,
  revision: PaymentRequestRevision,
  view: JeffSubmissionView,
  fallbackBody: string,
): Promise<string> {
  const questions = view.questions.map(item => item.question.trim()).filter(Boolean);
  const fromFinanceChat = submittedInFinanceChat(request, revision, dependencies.configuration);
  try {
    const composed = await dependencies.finance.composeClarification({
      invoiceLabel: label,
      sender: request.senderContact.email ?? (fromFinanceChat ? "finance chat" : "employee"),
      questions: questions.length > 0 ? questions : view.missingItems,
      canAskSender: !fromFinanceChat,
    });
    if (composed) return composed;
  } catch {
    // A model outage must not silence the request for information.
  }
  return fallbackBody;
}

export function createPaymentProjection(
  dependencies: PaymentDependencies,
  notifications: PaymentNotifications,
) {
  return {
    async project(
      input: PaymentWorkflowInput,
      view: JeffSubmissionView,
      options: ProjectionOptions,
    ): Promise<JeffSubmissionView> {
      const [request, currentRevision] = await Promise.all([
        dependencies.gbrain.getPaymentRequest(input.paymentRequestId),
        dependencies.gbrain.getPaymentRequestRevision(input.paymentRequestId),
      ]);
      const clarification = view.nextAction === "requester_clarification";
      const clarificationBody = clarification ? clarificationText(view) : "";
      const clarificationReference = clarification ? stableIdentifier(
        "clarification", view.submissionId, String(view.revision), clarificationBody,
        options.requesterReplyReference ?? String(currentRevision.data.clarificationReplyReference ?? "initial"),
      ) : null;
      if (clarificationReference) await dependencies.gbrain.savePrivateObject({
        privateObjectId: clarificationReference,
        idempotencyKey: stableIdentifier("private_write", clarificationReference),
        readerClientId: dependencies.configuration.gbrain.clientId,
        mediaType: "text/plain",
        bytes: Buffer.from(clarificationBody),
      });
      const approved = clarificationReference !== null
        && currentRevision.data.approvedClarificationReference === clarificationReference;
      const state = approved ? "awaiting_requester" : options.reason === "finance_reject" ? "rejected" : requestState(view);
      const terminalOutcome = state === "completed"
        ? "completed" as const
        : state === "cancelled"
          ? "cancelled" as const
          : state === "rejected"
            ? "rejected" as const
            : state === "operator_required"
              ? "operator_required" as const
              : undefined;
      const actor = options.actor ?? {
        kind: "invoice_agent",
        reference: dependencies.configuration.invoiceAgentProcessorClientId,
        channel: "internal",
      } as const;
      const requesterReplyReferences = options.requesterReplyReference
        ? [...new Set([
            ...recentStringList(currentRevision.data.requesterReplyReferences),
            options.requesterReplyReference,
          ])]
        : recentStringList(currentRevision.data.requesterReplyReferences);
      const revision = {
        ...currentRevision.data,
        schemaVersion: "1",
        reason: options.reason,
        submissionId: view.submissionId,
        submissionRevision: view.revision,
        nextAction: view.nextAction,
        missingItems: view.missingItems,
        ...(view.selectedProvider !== undefined ? { selectedProvider: view.selectedProvider } : {}),
        ...(view.operatorReason ? { operatorReason: view.operatorReason } : {}),
        clarificationReference,
        ...(options.invoiceSource ? {
          currentInvoicePrivateObjectReference: options.invoiceSource.privateObjectId,
          currentInvoiceMediaType: options.invoiceSource.mediaType,
        } : {}),
        ...(clarification ? {
          clarificationReplyReference: options.requesterReplyReference
            ?? currentRevision.data.clarificationReplyReference ?? "initial",
        } : {}),
        ...(requesterReplyReferences.length > 0 ? { requesterReplyReferences } : {}),
        ...(options.downstreamSubmitted === undefined
          ? {}
          : { downstreamSubmitted: options.downstreamSubmitted }),
        ...(options.requesterReplyReference ? { reminderSchedule: null } : {}),
        ...(options.requesterChannel
          ? { lastRequesterChannel: options.requesterChannel }
          : {}),
        ...(options.requesterConversationReference
          ? { lastRequesterConversationReference: options.requesterConversationReference }
          : {}),
        ...(options.requesterInternetMessageReference
          ? { lastRequesterInternetMessageReference: options.requesterInternetMessageReference }
          : {}),
      };
      const alreadyAwaitingPayment = view.nextAction === "track_payment"
        && request.state === "awaiting_payment_status";
      const projectionAlreadyCurrent = (
        request.state === state || alreadyAwaitingPayment
      )
        && currentRevision.data.submissionId === view.submissionId
        && currentRevision.data.submissionRevision === view.revision
        && (
          options.downstreamSubmitted === undefined
          || currentRevision.data.downstreamSubmitted === options.downstreamSubmitted
        )
        && (
          !options.requesterReplyReference
          || recentStringList(currentRevision.data.requesterReplyReferences).includes(options.requesterReplyReference)
        );
      const projected = projectionAlreadyCurrent
        ? request
        : await dependencies.gbrain.appendPaymentRequest({
            requestId: input.paymentRequestId,
            expectedRevision: request.revision,
            idempotencyKey: stableIdentifier(
              "request_projection",
              view.submissionId,
              String(view.revision),
              state,
              options.reason,
              options.requesterReplyReference ?? "no_requester_reply",
            ),
            actor,
            state,
            missingItems: view.missingItems,
            revision,
            submissionId: view.submissionId,
            ...(state === "awaiting_finance_review"
              ? { reviewReference: clarificationReference ?? stableIdentifier("review", input.paymentRequestId, String(view.revision)) }
              : {}),
            ...(terminalOutcome ? { terminalOutcome } : {}),
          });

      if (clarification && !approved) {
        const label = invoiceLabel(input.paymentRequestId, currentRevision.data.facts);
        const party = invoicePartyLabel(currentRevision.data.facts, request.senderContact.email);
        await notifications.enqueueFinanceDocument(input, `${label}\nReply to this message to ask about it or give an instruction.`);
        await notifications.enqueueComposedFinance(
          input, "clarification_review",
          stableIdentifier("notify", input.paymentRequestId, String(clarificationReference)),
          async () => [
            `${label} — ${party}`,
            await clarificationMessage(dependencies, label, request, currentRevision, view, clarificationBody),
          ].join("\n\n"),
        );
      }
      if (view.nextAction === "finance_review") {
        // The invoice and the decision it needs travel as one message. State
        // names and an empty concerns line told people nothing.
        const label = invoiceLabel(input.paymentRequestId, currentRevision.data.facts);
        const party = invoicePartyLabel(currentRevision.data.facts, request.senderContact.email);
        const providers = view.providerOptions.map(providerLabel).join(", ");
        await notifications.enqueueFinanceDocument(input, [
          `${label} — ${party}`,
          view.missingItems.length > 0 ? `Needs attention: ${missingItemList(view.missingItems)}` : "",
          providers ? `Which bank should the draft use: ${providers}?` : "",
          "Reply here in plain language. You can also ask about the invoice.",
        ].filter(Boolean).join("\n"));
      }
      if (view.nextAction === "track_payment") {
        const label = invoiceLabel(input.paymentRequestId, currentRevision.data.facts);
        const provider = view.draft?.provider;
        await notifications.enqueueFinance(input, "draft_created",
          stableIdentifier("notify", input.paymentRequestId, "finance_draft"),
          `${label}: ${provider ? `a ${providerLabel(provider)} draft` : "a bank draft"} was created. The payment has not been sent yet.`);
        await notifications.enqueueRequester(
          input,
          "draft_placed",
          stableIdentifier("notify", input.paymentRequestId, "placed"),
          "Your invoice has been placed for payment as a bank draft. It has not yet been reported as paid.",
        );
        if (!alreadyAwaitingPayment) await dependencies.gbrain.appendPaymentRequest({
          requestId: input.paymentRequestId,
          expectedRevision: projected.revision,
          idempotencyKey: stableIdentifier(
            "request_projection",
            view.submissionId,
            String(view.revision),
            "awaiting_payment_status",
            options.reason,
          ),
          actor,
          state: "awaiting_payment_status",
          missingItems: view.missingItems,
          revision: {
            ...revision,
            reason: "draft_placement_recorded",
            nextAction: "track_payment",
          },
          submissionId: view.submissionId,
        });
      }
      if (view.state === "payment_sent") {
        const label = invoiceLabel(input.paymentRequestId, currentRevision.data.facts);
        const provider = view.draft?.provider ?? view.selectedProvider;
        await notifications.enqueueFinance(input, "payment_confirmed",
          stableIdentifier("notify", input.paymentRequestId, "finance_payment_sent"),
          `${label}: ${provider ? providerLabel(provider) : "the bank"} reports the payment as sent.`);
        await notifications.enqueueRequester(
          input,
          "payment_sent",
          stableIdentifier("notify", input.paymentRequestId, "payment_sent"),
          "Payment has now been reported as sent. Thank you.",
        );
      }
      if (view.nextAction === "operator") {
        const label = invoiceLabel(input.paymentRequestId, currentRevision.data.facts);
        const bank = view.selectedProvider ? providerLabel(view.selectedProvider) : undefined;
        await notifications.enqueueExplainedFinance(
          input,
          "operator_required",
          stableIdentifier("notify", input.paymentRequestId, "operator", String(view.revision)),
          `${label} — ${invoicePartyLabel(currentRevision.data.facts, request.senderContact.email)}`,
          {
            whatHappened: operatorReasonFact(view.operatorReason, view.selectedProvider),
            nextStep: `Jeff has stopped processing this invoice and no payment was sent. ${bank
              ? `Check ${bank} for a draft of this invoice before creating one anywhere else.`
              : "Finish this invoice by hand."}`,
          },
          `${label} needs manual review. Jeff could not determine a safe next step, so no payment status was assumed.`,
        );
      }
      return workflowSafeView(view);
    },

    async markReadyForSubmission(
      input: PaymentWorkflowInput,
      idempotencyReference: string,
      actor: PaymentActor,
    ) {
      const [request, currentRevision] = await Promise.all([
        dependencies.gbrain.getPaymentRequest(input.paymentRequestId),
        dependencies.gbrain.getPaymentRequestRevision(input.paymentRequestId),
      ]);
      return await dependencies.gbrain.appendPaymentRequest({
        requestId: input.paymentRequestId,
        expectedRevision: request.revision,
        idempotencyKey: stableIdentifier(
          "request_ready",
          input.paymentRequestId,
          idempotencyReference,
        ),
        actor,
        state: "ready_for_submission",
        missingItems: [],
        revision: {
          ...currentRevision.data,
          schemaVersion: "1",
          readiness: "source_available_for_invoice_agent",
        },
      });
    },
  };
}

export type PaymentProjection = ReturnType<typeof createPaymentProjection>;

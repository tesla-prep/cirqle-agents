import type {
  JeffSubmissionView,
  PaymentRequestState,
  PaymentWorkflowInput,
} from "../domain.js";
import { stableIdentifier } from "../identifiers.js";
import type {
  PaymentActor,
  PaymentDependencies,
} from "./payment-activity-dependencies.js";
import {
  clarificationText,
  type PaymentNotifications,
} from "./payment-notifications.js";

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
    questions: view.questions,
    providerOptions: view.providerOptions,
    messages: [],
    duplicate: view.duplicate,
  };
}

function requestState(view: JeffSubmissionView): PaymentRequestState {
  if (view.state === "payment_sent") return "completed";
  if (view.state === "cancelled") return "cancelled";
  if (view.nextAction === "requester_clarification") return "awaiting_requester";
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
  suppressClarification?: boolean;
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
      const state = options.reason === "finance_reject" ? "rejected" : requestState(view);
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
          || requesterReplyReferences.includes(options.requesterReplyReference)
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
              ? { reviewReference: stableIdentifier("review", input.paymentRequestId) }
              : {}),
            ...(terminalOutcome ? { terminalOutcome } : {}),
          });

      if (view.nextAction === "requester_clarification" && !options.suppressClarification) {
        await notifications.enqueueRequester(
          input,
          "clarification_required",
          stableIdentifier("notify", input.paymentRequestId, "clarification", String(view.revision)),
          clarificationText(view),
        );
      }
      if (view.nextAction === "finance_review") {
        await notifications.enqueueFinance(
          input,
          "finance_review",
          stableIdentifier("notify", input.paymentRequestId, "finance", String(view.revision)),
          [
            `Finance review: ${input.paymentRequestId}`,
            `State: ${view.state}`,
            `Concerns: ${view.missingItems.length > 0 ? view.missingItems.join(", ") : "none reported"}`,
            `Decision needed: Choose one draft provider: ${view.providerOptions.join(", ")}.`,
            "Use /process <request-id> <revolut|mercury|wise> or /reject <request-id>.",
          ].join("\n"),
        );
      }
      if (view.nextAction === "track_payment") {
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
        await notifications.enqueueRequester(
          input,
          "payment_sent",
          stableIdentifier("notify", input.paymentRequestId, "payment_sent"),
          "Payment has now been reported as sent. Thank you.",
        );
      }
      if (view.nextAction === "operator") {
        await notifications.enqueueFinance(
          input,
          "operator_required",
          stableIdentifier("notify", input.paymentRequestId, "operator", String(view.revision)),
          `Operator action required for ${input.paymentRequestId}. State: ${view.state}. No payment status was inferred.`,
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
          readiness: "invoice_prerequisites_collected",
        },
      });
    },
  };
}

export type PaymentProjection = ReturnType<typeof createPaymentProjection>;

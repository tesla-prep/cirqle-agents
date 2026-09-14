import type { FinanceDecisionSignal, JeffSubmissionView, PaymentWorkflowInput } from "../domain.js";
import { stableIdentifier } from "../identifiers.js";
import type { PaymentDependencies } from "./payment-activity-dependencies.js";
import { staleDecisionText, type PaymentNotifications } from "./payment-notifications.js";
import type { createPaymentRequesterActivities } from "./payment-requester-activities.js";
import type { createPaymentReviewActivities } from "./payment-review-activities.js";

export function createPaymentFinanceActivities(
  dependencies: PaymentDependencies,
  notifications: PaymentNotifications,
  requester: ReturnType<typeof createPaymentRequesterActivities>,
  review: ReturnType<typeof createPaymentReviewActivities>,
) {
  return {
    async handleFinanceDecision(
      input: PaymentWorkflowInput,
      view: JeffSubmissionView,
      decision: FinanceDecisionSignal,
    ): Promise<JeffSubmissionView> {
      const request = await dependencies.gbrain.getPaymentRequest(input.paymentRequestId);
      const revision = await dependencies.gbrain.getPaymentRequestRevision(input.paymentRequestId);
      const replay = decision.decision === "clarify_sender"
        && revision.data.clarificationApprovalCommand === decision.idempotencyKey
        && revision.data.approvedClarificationReference === decision.reviewReference;
      const active = request.terminalOutcome === null
        && request.revision === decision.paymentRequestRevision
        && request.reviewReference === decision.reviewReference
        && ["awaiting_finance_review", "awaiting_requester"].includes(request.state);
      if (!active && !replay) {
        await notifications.enqueueFinance(input, "stale_finance_decision",
          stableIdentifier("notify", decision.idempotencyKey, "stale"),
          staleDecisionText(input.paymentRequestId));
        return view;
      }
      if (decision.decision === "clarify_sender") {
        if (view.nextAction !== "requester_clarification"
          || revision.data.clarificationReference !== decision.reviewReference) {
          await notifications.enqueueFinance(input, "clarification_unavailable",
            stableIdentifier("notify", decision.idempotencyKey, "unavailable"),
            `Invoice ${input.paymentRequestId}: there is no current question set for the sender. No email was queued.`);
          return view;
        }
        // One immutable question set, one approval, one outbox delivery. A new
        // question revision never inherits this permission.
        if (!replay && revision.data.approvedClarificationReference === decision.reviewReference) return view;
        if (!replay) await dependencies.gbrain.appendPaymentRequest({
          requestId: request.requestId, expectedRevision: request.revision,
          idempotencyKey: decision.idempotencyKey,
          actor: { kind: "finance_approver", reference: decision.approverReference, channel: "telegram" },
          state: "awaiting_requester", missingItems: request.missingItems,
          reviewReference: decision.reviewReference,
          revision: { ...revision.data,
            approvedClarificationReference: decision.reviewReference,
            clarificationApprovalCommand: decision.idempotencyKey,
            clarificationApproverReference: decision.approverReference,
          },
        });
        const text = (await dependencies.gbrain.loadPrivateObject(decision.reviewReference)).toString("utf8");
        await notifications.enqueueRequester(input, "approved_clarification",
          stableIdentifier("notify", input.paymentRequestId, "approved", decision.reviewReference), text,
          decision.reviewReference);
        await notifications.enqueueFinance(input, "clarification_approved",
          stableIdentifier("notify", decision.idempotencyKey, "approved"),
          `Invoice ${input.paymentRequestId}: the approved questions are queued for sending in the original email thread. New questions need a separate approval.`);
        return view;
      }
      if (decision.decision === "correct") {
        if (!["requester_clarification", "finance_review"].includes(view.nextAction) || !decision.correctionPrivateObjectId) {
          await notifications.enqueueFinance(input, "correction_unavailable",
            stableIdentifier("notify", decision.idempotencyKey, "unavailable"),
            `Invoice ${input.paymentRequestId}: there is no open request for details. The correction was not applied; wait for the current check to finish.`);
          return view;
        }
        return await requester.answerRequester(input, view.submissionId, view.revision, {
          idempotencyKey: decision.idempotencyKey, messageId: decision.idempotencyKey,
          privateObjectId: decision.correctionPrivateObjectId,
          receivedAt: "1970-01-01T00:00:00.000Z", channel: "telegram", mediaType: "text/plain",
          actorReference: decision.approverReference, internalCorrection: true,
        });
      }
      if (decision.decision === "process" && (view.nextAction !== "finance_review" || !decision.provider)) {
        await notifications.enqueueFinance(input, "bank_choice_unavailable",
          stableIdentifier("notify", decision.idempotencyKey, "unavailable"),
          `Invoice ${input.paymentRequestId}: the open questions about invoice details have to be resolved first. The bank choice was not applied.`);
        return view;
      }
      return await review.applyFinanceDecision(input, view.submissionId, view.revision, decision);
    },
  };
}

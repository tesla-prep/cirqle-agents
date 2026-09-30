import type { FinanceDecisionSignal, JeffSubmissionView, PaymentWorkflowInput } from "../domain.js";
import { invoiceLabel, invoicePartyLabel, providerLabel } from "../invoice-display.js";
import { stableIdentifier } from "../identifiers.js";
import type { PaymentDependencies } from "./payment-activity-dependencies.js";
import { staleDecisionText, submittedInFinanceChat, type PaymentNotifications } from "./payment-notifications.js";
import type { createPaymentRequesterActivities } from "./payment-requester-activities.js";
import type { createPaymentReviewActivities } from "./payment-review-activities.js";

function instructionFact(decision: FinanceDecisionSignal): string {
  if (decision.decision === "process") {
    return `create the draft in ${decision.provider ? providerLabel(decision.provider) : "a bank"}`;
  }
  if (decision.decision === "reject") return "reject the invoice";
  if (decision.decision === "correct") return "recheck the invoice with their correction";
  return "email the open questions to the supplier";
}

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
      const label = invoiceLabel(input.paymentRequestId, revision.data.facts);
      const header = `${label} — ${invoicePartyLabel(revision.data.facts, request.senderContact.email)}`;
      const replay = decision.decision === "clarify_sender"
        && revision.data.clarificationApprovalCommand === decision.idempotencyKey
        && revision.data.approvedClarificationReference === decision.reviewReference;
      const active = request.terminalOutcome === null
        && request.revision === decision.paymentRequestRevision
        && request.reviewReference === decision.reviewReference
        && ["awaiting_finance_review", "awaiting_requester"].includes(request.state);
      if (!active && !replay) {
        await notifications.enqueueExplainedFinance(input, "stale_finance_decision",
          stableIdentifier("notify", decision.idempotencyKey, "stale"), header, {
            whatHappened: `The team asked Jeff to ${instructionFact(decision)}, but they replied to an older message and the invoice has changed since.`,
            instructionApplied: "no",
            nextStep: "Reply to the latest message about this invoice if the instruction still applies.",
          }, staleDecisionText(label));
        return view;
      }
      if (decision.decision === "clarify_sender" && submittedInFinanceChat(request, revision, dependencies.configuration)) {
        await notifications.enqueueExplainedFinance(input, "clarification_unavailable",
          stableIdentifier("notify", decision.idempotencyKey, "unavailable"), header, {
            whatHappened: "The team asked Jeff to email questions to the supplier, but this invoice was submitted in the finance chat, so Jeff has no supplier address.",
            instructionApplied: "no",
            nextStep: "Answer the questions here, or forward them to the supplier yourself.",
          }, `${label} was submitted in the finance chat, so Jeff has no supplier address and did not send an email. Answer the questions here.`);
        return view;
      }
      if (decision.decision === "clarify_sender") {
        if (view.nextAction !== "requester_clarification"
          || revision.data.clarificationReference !== decision.reviewReference) {
          await notifications.enqueueExplainedFinance(input, "clarification_unavailable",
            stableIdentifier("notify", decision.idempotencyKey, "unavailable"), header, {
              whatHappened: "The team asked Jeff to email questions to the supplier, but Invoice Agent has no open questions for this invoice right now.",
              instructionApplied: "no",
              nextStep: "Nothing is needed now; Jeff will post any new questions here.",
            }, `${label}: there are no current questions to send to the supplier, so Jeff did not send an email.`);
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
        return view;
      }
      if (decision.decision === "correct") {
        if (!["requester_clarification", "finance_review"].includes(view.nextAction) || !decision.correctionPrivateObjectId) {
          await notifications.enqueueExplainedFinance(input, "correction_unavailable",
            stableIdentifier("notify", decision.idempotencyKey, "unavailable"), header, {
              whatHappened: "The team sent a correction, but Invoice Agent is checking the invoice right now and takes new details only after that check.",
              instructionApplied: "no",
              nextStep: "Send the correction again after Jeff's next update about this invoice.",
            }, `${label} is currently being checked and is not waiting for additional details. Your correction was not applied; wait for the next update and try again.`);
          return view;
        }
        return await requester.answerRequester(input, view.submissionId, view.revision, {
          idempotencyKey: decision.idempotencyKey, messageId: decision.idempotencyKey,
          privateObjectId: decision.correctionPrivateObjectId,
          receivedAt: "1970-01-01T00:00:00.000Z", channel: "telegram",
          mediaType: decision.correctionMediaType ?? "text/plain",
          ...(decision.correctionMediaType ? { replacesInvoice: true } : {}),
          ...(decision.correctionSupplementalPrivateObjectId
            ? { supplementalPrivateObjectId: decision.correctionSupplementalPrivateObjectId } : {}),
          actorReference: decision.approverReference, internalCorrection: true,
        });
      }
      // Finance may choose or change the bank whenever the invoice waits on
      // people; Invoice Agent refuses the change once a draft may exist.
      if (decision.decision === "process"
        && (!["finance_review", "requester_clarification"].includes(view.nextAction) || !decision.provider)) {
        await notifications.enqueueExplainedFinance(input, "bank_choice_unavailable",
          stableIdentifier("notify", decision.idempotencyKey, "unavailable"), header, {
            whatHappened: `The team asked Jeff to ${instructionFact(decision)}, but Invoice Agent is processing the invoice right now.`,
            instructionApplied: "no",
            nextStep: "Send the bank choice again after Jeff's next update about this invoice.",
          }, `${label} is being processed right now. Your bank choice was not applied; wait for the next update and try again.`);
        return view;
      }
      return await review.applyFinanceDecision(input, view.submissionId, view.revision, decision);
    },
  };
}

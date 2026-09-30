import type {
  FinanceDecisionSignal,
  JeffSubmissionView,
  PaymentWorkflowInput,
} from "../domain.js";
import { invoiceLabel } from "../invoice-display.js";
import { stableIdentifier } from "../identifiers.js";
import type { PaymentDependencies } from "./payment-activity-dependencies.js";
import {
  missingText,
  missingItemList,
  staleDecisionText,
  submittedInFinanceChat,
  type PaymentNotifications,
} from "./payment-notifications.js";
import {
  type PaymentProjection,
  workflowSafeView,
} from "./payment-projection.js";

export function createPaymentReviewActivities(
  dependencies: PaymentDependencies,
  notifications: PaymentNotifications,
  projection: PaymentProjection,
) {
  return {
    async applyFinanceDecision(
      input: PaymentWorkflowInput,
      submissionId: string,
      expectedRevision: number,
      decision: FinanceDecisionSignal,
    ): Promise<JeffSubmissionView> {
      const [paymentRequest, currentRevision] = await Promise.all([
        dependencies.gbrain.getPaymentRequest(input.paymentRequestId),
        dependencies.gbrain.getPaymentRequestRevision(input.paymentRequestId),
      ]);
      const label = invoiceLabel(input.paymentRequestId, currentRevision.data.facts);
      if (
        !["awaiting_finance_review", "awaiting_requester"].includes(paymentRequest.state)
        || paymentRequest.revision !== decision.paymentRequestRevision
        || paymentRequest.reviewReference !== decision.reviewReference
      ) {
        await notifications.enqueueFinance(
          input,
          "stale_finance_decision",
          stableIdentifier("notify", decision.idempotencyKey, "stale"),
          staleDecisionText(label),
        );
        return workflowSafeView(await dependencies.invoiceAgent.status(submissionId));
      }
      const view = decision.decision === "reject"
        ? await dependencies.invoiceAgent.cancel(submissionId, {
            schemaVersion: "1",
            expectedRevision,
            idempotencyKey: decision.idempotencyKey,
          })
        : await dependencies.invoiceAgent.chooseProvider(submissionId, {
            schemaVersion: "1",
            expectedRevision,
            idempotencyKey: decision.idempotencyKey,
            provider: decision.provider,
          });
      return await projection.project(input, view, {
        reason: decision.decision === "reject" ? "finance_reject" : "finance_decision",
        actor: {
          kind: "finance_approver",
          reference: decision.approverReference,
          channel: "telegram",
        },
      });
    },

    async refreshPaymentStatus(
      input: PaymentWorkflowInput,
      submissionId: string,
    ): Promise<JeffSubmissionView> {
      return await projection.project(
        input,
        await dependencies.invoiceAgent.status(submissionId),
        { reason: "status_refresh" },
      );
    },

    async enqueueReminder(
      input: PaymentWorkflowInput,
      kind: "first" | "second",
      missingItems: readonly string[],
      cycle: number,
    ): Promise<void> {
      const currentRevision = await dependencies.gbrain.getPaymentRequestRevision(
        input.paymentRequestId,
      );
      const label = invoiceLabel(input.paymentRequestId, currentRevision.data.facts);
      await notifications.enqueueFinance(
        input,
        `${kind}_reminder`,
        stableIdentifier("notify", input.paymentRequestId, kind, String(cycle)),
        `${label} ${kind === "first" ? "is waiting" : "is still waiting"} for your response.${missingText(missingItems)} No reminder was sent to the supplier automatically.`,
      );
    },

    async recordReminderDue(
      input: PaymentWorkflowInput,
      kind: "first_reminder" | "second_reminder" | "stalled_escalation",
      dueAt: string,
      cycle: number,
    ): Promise<void> {
      const [request, currentRevision] = await Promise.all([
        dependencies.gbrain.getPaymentRequest(input.paymentRequestId),
        dependencies.gbrain.getPaymentRequestRevision(input.paymentRequestId),
      ]);
      await dependencies.gbrain.appendPaymentRequest({
        requestId: input.paymentRequestId,
        expectedRevision: request.revision,
        idempotencyKey: stableIdentifier(
          "reminder_due",
          input.paymentRequestId,
          kind,
          String(cycle),
          dueAt,
        ),
        actor: {
          kind: "service",
          reference: dependencies.configuration.gbrain.clientId,
          channel: "internal",
        },
        state: request.state,
        missingItems: request.missingItems,
        revision: {
          ...currentRevision.data,
          schemaVersion: "1",
          reminderSchedule: { kind, dueAt, cycle },
        },
        ...(request.submissionId ? { submissionId: request.submissionId } : {}),
        ...(request.reviewReference ? { reviewReference: request.reviewReference } : {}),
      });
    },

    async escalateStalled(
      input: PaymentWorkflowInput,
      missingItems: readonly string[],
      cycle: number,
    ): Promise<void> {
      const [request, currentRevision] = await Promise.all([
        dependencies.gbrain.getPaymentRequest(input.paymentRequestId),
        dependencies.gbrain.getPaymentRequestRevision(input.paymentRequestId),
      ]);
      const label = invoiceLabel(input.paymentRequestId, currentRevision.data.facts);
      const supplierOption = submittedInFinanceChat(request, currentRevision, dependencies.configuration)
        ? "" : " or ask Jeff to contact the supplier";
      await notifications.enqueueFinance(
        input,
        "stalled_request",
        stableIdentifier("notify", input.paymentRequestId, "stalled", String(cycle)),
        `${label} is still waiting for your response. Needed: ${missingItemList(missingItems)}. Reply with the details${supplierOption}.`,
      );
    },

    async reportSequenceGap(
      input: PaymentWorkflowInput,
      expectedSequence: number,
      receivedSequence: number,
    ): Promise<void> {
      const [request, currentRevision] = await Promise.all([
        dependencies.gbrain.getPaymentRequest(input.paymentRequestId),
        dependencies.gbrain.getPaymentRequestRevision(input.paymentRequestId),
      ]);
      const label = invoiceLabel(input.paymentRequestId, currentRevision.data.facts);
      const gapAlreadyRecorded = request.state === "operator_required"
        && currentRevision.data.reason === "status_sequence_gap"
        && currentRevision.data.expectedStatusSequence === expectedSequence
        && currentRevision.data.receivedStatusSequence === receivedSequence;
      if (!gapAlreadyRecorded) {
        await dependencies.gbrain.appendPaymentRequest({
          requestId: input.paymentRequestId,
          expectedRevision: request.revision,
          idempotencyKey: stableIdentifier(
            "status_gap",
            input.paymentRequestId,
            String(expectedSequence),
            String(receivedSequence),
          ),
          actor: {
            kind: "service",
            reference: dependencies.configuration.gbrain.clientId,
            channel: "internal",
          },
          state: "operator_required",
          missingItems: request.missingItems,
          revision: {
            ...currentRevision.data,
            schemaVersion: "1",
            reason: "status_sequence_gap",
            expectedStatusSequence: expectedSequence,
            receivedStatusSequence: receivedSequence,
          },
          ...(request.submissionId ? { submissionId: request.submissionId } : {}),
          terminalOutcome: "operator_required",
        });
      }
      await notifications.enqueueFinance(
        input,
        "status_sequence_gap",
        stableIdentifier(
          "notify",
          input.paymentRequestId,
          "status_gap",
          String(expectedSequence),
          String(receivedSequence),
        ),
        `${label}: payment-status updates arrived out of order (expected update ${expectedSequence}, received ${receivedSequence}). Automatic processing is paused for manual review.`,
      );
    },
  };
}

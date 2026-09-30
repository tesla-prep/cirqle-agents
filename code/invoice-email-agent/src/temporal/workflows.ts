export { financeChatWorkflow } from "./finance-chat-workflow.js";
import {
  WorkflowExecutionAlreadyStartedError,
  WorkflowIdReusePolicy,
} from "@temporalio/common";
import {
  ParentClosePolicy,
  condition,
  defineSignal,
  getExternalWorkflowHandle,
  patched,
  proxyActivities,
  setHandler,
  startChild,
} from "@temporalio/workflow";

import { businessDayDelay } from "../business-calendar.js";
import type {
  FinanceDecisionSignal,
  InvoiceStatusSignal,
  PaymentWorkflowInput,
  RequesterReplySignal,
} from "../domain.js";
import type { IntakeActivities } from "./intake-activities.js";
import type { PaymentActivities } from "./payment-activities.js";
import {
  INVOICE_EMAIL_SIGNALS,
  INVOICE_EMAIL_WORKFLOW_NAME,
  paymentWorkflowId,
  type GmailNotificationWorkflowInput,
} from "./contracts.js";

const requesterReplySignal = defineSignal<[RequesterReplySignal]>(
  INVOICE_EMAIL_SIGNALS.requesterReply,
);
const financeDecisionSignal = defineSignal<[FinanceDecisionSignal]>(
  INVOICE_EMAIL_SIGNALS.financeDecision,
);
const statusSignal = defineSignal<[InvoiceStatusSignal]>(
  INVOICE_EMAIL_SIGNALS.status,
);

// Before this patch a skipped callback number stopped the invoice for good.
const STATUS_GAP_REFRESH_PATCH = "jeff-status-gap-refresh-v1";
// Before this patch a sender's email waited until Invoice Agent asked a question.
const REPLY_IN_REVIEW_PATCH = "jeff-reply-in-review-v1";

const intake = proxyActivities<IntakeActivities>({
  startToCloseTimeout: "3 minutes",
  scheduleToCloseTimeout: "15 minutes",
  retry: { maximumAttempts: 5, initialInterval: "2 seconds", maximumInterval: "1 minute" },
});
const payment = proxyActivities<PaymentActivities>({
  startToCloseTimeout: "3 minutes",
  scheduleToCloseTimeout: "15 minutes",
  retry: { maximumAttempts: 5, initialInterval: "2 seconds", maximumInterval: "1 minute" },
});

export async function gmailNotificationWorkflow(
  input?: GmailNotificationWorkflowInput,
): Promise<{ processedMessages: number }> {
  const messageIds = await intake.discoverGmailMessages(input);
  let processedMessages = 0;
  for (const messageId of messageIds) {
    const work = await intake.prepareGmailMessage(messageId);
    if (work.kind === "ignored") continue;
    processedMessages += 1;
    if (work.kind === "reply") {
      await Promise.all(work.paymentRequestIds.map(
        async paymentRequestId => await getExternalWorkflowHandle(
          paymentWorkflowId(paymentRequestId),
        ).signal(
          requesterReplySignal,
          work.reply,
        ),
      ));
      continue;
    }
    for (const request of work.requests) {
      try {
        await startChild<typeof invoiceEmailWorkflow>(INVOICE_EMAIL_WORKFLOW_NAME, {
          workflowId: paymentWorkflowId(request.paymentRequestId),
          args: [request],
          parentClosePolicy: ParentClosePolicy.ABANDON,
          workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
          memo: {
            paymentRequestId: request.paymentRequestId,
            runtime: "invoice-email",
          },
          staticSummary: "Durable email invoice request",
        });
      } catch (error) {
        // A rescan can discover the same message again. The request workflow's
        // deterministic ID makes the already-running execution authoritative.
        if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
      }
    }
  }
  return { processedMessages };
}

export async function invoiceEmailWorkflow(
  input: PaymentWorkflowInput,
): Promise<{ state: string; submissionId: string }> {
  const requesterReplies: RequesterReplySignal[] = [];
  const financeDecisions: FinanceDecisionSignal[] = [];
  const statusEvents: InvoiceStatusSignal[] = [];
  const processedCommands = new Set<string>();
  const reportedGaps = new Set<string>();
  let expectedStatusSequence = 1;
  let reminderPhase = 0;
  let reminderCycle = 1;

  setHandler(requesterReplySignal, signal => {
    if (!processedCommands.has(signal.idempotencyKey)) requesterReplies.push(signal);
  });
  setHandler(financeDecisionSignal, signal => {
    if (!processedCommands.has(signal.idempotencyKey)) financeDecisions.push(signal);
  });
  setHandler(statusSignal, signal => {
    if (signal.paymentRequestId === input.paymentRequestId) statusEvents.push(signal);
  });

  let view = await payment.initializePaymentRequest(input);

  const refreshForStatusEvents = async (): Promise<"processed" | "gap" | "none"> => {
    statusEvents.sort((left, right) => left.sequence - right.sequence);
    while (statusEvents[0] && statusEvents[0].sequence < expectedStatusSequence) {
      statusEvents.shift();
    }
    const next = statusEvents[0];
    if (!next) return "none";
    if (next.sequence > expectedStatusSequence) {
      if (!patched(STATUS_GAP_REFRESH_PATCH)) {
        const key = `${expectedStatusSequence}:${next.sequence}`;
        if (!reportedGaps.has(key)) {
          reportedGaps.add(key);
          await payment.reportSequenceGap(input, expectedStatusSequence, next.sequence);
        }
        return "gap";
      }
      // A callback only wakes this workflow and refreshPaymentStatus reads the
      // current state, so a lost callback loses nothing.
      expectedStatusSequence = next.sequence;
    }
    statusEvents.shift();
    expectedStatusSequence += 1;
    view = await payment.refreshPaymentStatus(input, view.submissionId);
    return "processed";
  };

  while (true) {
    const statusRefresh = await refreshForStatusEvents();
    if (statusRefresh === "processed") continue;
    if (statusRefresh === "gap") {
      return { state: "operator_required", submissionId: view.submissionId };
    }
    if (view.state === "payment_sent" || view.state === "cancelled") {
      return { state: view.state, submissionId: view.submissionId };
    }
    if (view.nextAction === "operator" || view.state === "failed") {
      return { state: view.state, submissionId: view.submissionId };
    }

    let decision = financeDecisions.shift();
    while (decision && processedCommands.has(decision.idempotencyKey)) decision = financeDecisions.shift();
    if (decision) {
      view = await payment.handleFinanceDecision(input, view, decision);
      processedCommands.add(decision.idempotencyKey);
      continue;
    }

    if (view.nextAction === "requester_clarification") {
      let reply = requesterReplies.shift();
      while (reply && processedCommands.has(reply.idempotencyKey)) {
        reply = requesterReplies.shift();
      }
      if (reply) {
        processedCommands.add(reply.idempotencyKey);
        view = await payment.answerRequester(
          input,
          view.submissionId,
          view.revision,
          reply,
        );
        reminderPhase = 0;
        reminderCycle += 1;
        continue;
      }
      const waitMs = reminderPhase === 0
        ? businessDayDelay({
            nowMs: Date.now(),
            businessDays: 1,
            timeZone: input.businessTimeZone,
            holidays: input.businessHolidays,
          })
        : reminderPhase < 3
          ? businessDayDelay({
              nowMs: Date.now(),
              businessDays: 2,
              timeZone: input.businessTimeZone,
              holidays: input.businessHolidays,
            })
          : input.reportingPollMs;
      if (reminderPhase < 3) {
        const kind = reminderPhase === 0
          ? "first_reminder"
          : reminderPhase === 1
            ? "second_reminder"
            : "stalled_escalation";
        await payment.recordReminderDue(
          input,
          kind,
          new Date(Date.now() + waitMs).toISOString(),
          reminderCycle,
        );
      }
      const woke = await condition(
        () => financeDecisions.length > 0 || requesterReplies.length > 0 || statusEvents.length > 0,
        waitMs,
      );
      if (woke) continue;
      if (reminderPhase === 0) {
        await payment.enqueueReminder(input, "first", view.missingItems, reminderCycle);
      } else if (reminderPhase === 1) {
        await payment.enqueueReminder(input, "second", view.missingItems, reminderCycle);
      } else if (reminderPhase === 2) {
        await payment.escalateStalled(input, view.missingItems, reminderCycle);
      } else if (view.state !== "received") {
        view = await payment.refreshPaymentStatus(input, view.submissionId);
      }
      reminderPhase += 1;
      continue;
    }

    if (view.nextAction === "finance_review") {
      // Invoice Agent keeps the sender's words for the analysis after the
      // bank choice, so they no longer wait for a question.
      const repliesInReview = patched(REPLY_IN_REVIEW_PATCH);
      if (repliesInReview) {
        let reply = requesterReplies.shift();
        while (reply && processedCommands.has(reply.idempotencyKey)) reply = requesterReplies.shift();
        if (reply) {
          processedCommands.add(reply.idempotencyKey);
          view = await payment.answerRequester(input, view.submissionId, view.revision, reply);
          continue;
        }
      }
      const woke = await condition(
        () => financeDecisions.length > 0 || statusEvents.length > 0
          || (repliesInReview && requesterReplies.length > 0),
        input.reportingPollMs,
      );
      if (!woke) view = await payment.refreshPaymentStatus(input, view.submissionId);
      continue;
    }

    const pollMs = view.nextAction === "track_payment"
      ? input.reportingPollMs
      : input.statusPollMs;
    const woke = await condition(() => financeDecisions.length > 0 || statusEvents.length > 0, pollMs);
    if (!woke) view = await payment.refreshPaymentStatus(input, view.submissionId);
  }
}

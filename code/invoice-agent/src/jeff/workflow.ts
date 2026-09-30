import { WorkflowExecutionAlreadyStartedError } from "@temporalio/common";
import { continueAsNew, ParentClosePolicy, patched, proxyActivities, sleep, startChild } from "@temporalio/workflow";
import type { JeffCommandJob, JeffTrackedDraft } from "./contracts.js";
import type { createJeffPaymentWatchActivities, JeffDraftObservation } from "./payment-watch.js";
import type { createJeffActivities } from "./processing.js";

const { processJeffCommand, failJeffCommand } = proxyActivities<ReturnType<typeof createJeffActivities>>({
  startToCloseTimeout: "10 minutes",
  scheduleToCloseTimeout: "1 hour",
  retry: { maximumAttempts: 5, initialInterval: "5 seconds", maximumInterval: "1 minute" },
});
const watch = proxyActivities<ReturnType<typeof createJeffPaymentWatchActivities>>({
  startToCloseTimeout: "10 minutes",
  retry: { maximumAttempts: 5, initialInterval: "30 seconds", maximumInterval: "10 minutes" },
});

// Before this patch no draft was watched, so "payment sent" never arrived.
const PAYMENT_WATCH_PATCH = "jeff-payment-watch-v1";
// REQ-INV-008: check the bank every three hours.
const WATCH_INTERVAL = "3 hours";
const CHECKS_PER_RUN = 100;

// Only opaque command references enter Temporal. Invoice bytes, answers and
// conversation text are loaded and persisted by the activity in private storage.
export async function jeffInvoiceCommandWorkflow(job: JeffCommandJob): Promise<void> {
  let tracked: JeffTrackedDraft | undefined;
  try { tracked = await processJeffCommand(job); }
  catch { await failJeffCommand(job); return; }
  if (tracked && patched(PAYMENT_WATCH_PATCH)) {
    try {
      await startChild(jeffPaymentWatchWorkflow, {
        args: [tracked],
        workflowId: `jeff-payment-watch:${tracked.submissionId}:${tracked.draftReference}`,
        parentClosePolicy: ParentClosePolicy.ABANDON,
      });
    } catch (error) {
      if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
    }
  }
}

// Reads the draft in the bank until it is paid or can no longer be paid, then
// reports that once. An observation that failed to report is retried as is.
export async function jeffPaymentWatchWorkflow(
  draft: JeffTrackedDraft,
  pending?: JeffDraftObservation & { status: "payment_sent" | "missing" },
): Promise<void> {
  for (let check = 0; check < CHECKS_PER_RUN; check += 1) {
    await sleep(WATCH_INTERVAL);
    if (!pending) {
      let observation: JeffDraftObservation;
      try { observation = await watch.readTrackedDraftStatus(draft); }
      catch { continue; } // A bank or GBrain outage only delays the next check.
      if (observation.status === "closed") return;
      if (observation.status === "drafted") continue;
      pending = { ...observation, status: observation.status };
    }
    try {
      if (await watch.reportTrackedDraftStatus(draft, pending)) return;
      pending = undefined;
    } catch {
      // Keep the observation; the next check reports it again.
    }
  }
  await continueAsNew<typeof jeffPaymentWatchWorkflow>(draft, pending);
}

import { proxyActivities } from "@temporalio/workflow";
import type { JeffCommandJob } from "./contracts.js";
import type { createJeffActivities } from "./processing.js";

const { processJeffCommand, failJeffCommand } = proxyActivities<ReturnType<typeof createJeffActivities>>({
  startToCloseTimeout: "10 minutes",
  scheduleToCloseTimeout: "1 hour",
  retry: { maximumAttempts: 5, initialInterval: "5 seconds", maximumInterval: "1 minute" },
});

// Only opaque command references enter Temporal. Invoice bytes, answers and
// conversation text are loaded and persisted by the activity in private storage.
export async function jeffInvoiceCommandWorkflow(job: JeffCommandJob): Promise<void> {
  try { await processJeffCommand(job); }
  catch { await failJeffCommand(job); }
}

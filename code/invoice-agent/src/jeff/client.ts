import { WorkflowIdConflictPolicy, WorkflowIdReusePolicy, type Client } from "@temporalio/client";

import type { InvoiceIngressConfiguration } from "../config.js";
import { JeffInvoiceApplication } from "./application.js";
import { JEFF_COMMAND_WORKFLOW } from "./contracts.js";
import { JeffGBrainClient } from "./gbrain-client.js";
import { stableKey } from "./identifiers.js";

export function createJeffApplication(configuration: InvoiceIngressConfiguration, client: Client): JeffInvoiceApplication | undefined {
  if (!configuration.jeff) return undefined;
  const processor = configuration.jeff.processorApi;
  return new JeffInvoiceApplication(new JeffGBrainClient(processor, processor.clientId), async job => {
    await client.workflow.start(JEFF_COMMAND_WORKFLOW, {
      workflowId: stableKey("jeff_workflow", job.submissionId, job.commandId),
      taskQueue: configuration.temporal.invoiceTaskQueue,
      args: [job],
      workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
      workflowIdConflictPolicy: WorkflowIdConflictPolicy.USE_EXISTING,
    });
  });
}

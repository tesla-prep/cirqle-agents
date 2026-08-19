import { WithStartWorkflowOperation, type Client } from "@temporalio/client";
import {
  WorkflowIdConflictPolicy,
  WorkflowIdReusePolicy,
} from "@temporalio/common";
import { classifyTemporalClientFailure } from "@cirqle/orchestration";

import type { CustomerFacingTemporalConfiguration } from "../config.js";
import type { CustomerConversationEvent } from "../contracts.js";
import {
  ADMIT_CUSTOMER_EVENT_UPDATE,
  CUSTOMER_CONVERSATION_WORKFLOW,
} from "./contracts.js";

function workflowId(contactId: number): string {
  return `customer-facing:contact:${contactId}`;
}

export class CustomerConversationTemporalClient {
  constructor(
    private readonly client: Client,
    private readonly configuration: CustomerFacingTemporalConfiguration,
  ) {}

  async admit(event: CustomerConversationEvent): Promise<void> {
    const start = new WithStartWorkflowOperation(
      CUSTOMER_CONVERSATION_WORKFLOW,
      {
        workflowId: workflowId(event.contactId),
        taskQueue: this.configuration.taskQueue,
        args: [{ contactId: event.contactId }],
        workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE,
        workflowIdConflictPolicy: WorkflowIdConflictPolicy.USE_EXISTING,
        memo: { runtime: "customer-facing", contactId: event.contactId },
        staticSummary: "Durable customer conversation ownership",
      },
    );
    try {
      await this.client.withDeadline(
        Date.now() + this.configuration.rpcTimeoutMs,
        async () =>
          await this.client.workflow.startUpdateWithStart(
            ADMIT_CUSTOMER_EVENT_UPDATE,
            {
              args: [event],
              updateId: `respond-io:${event.eventId}`,
              waitForStage: "ACCEPTED",
              startWorkflowOperation: start,
            },
          ),
      );
    } catch (error) {
      classifyTemporalClientFailure(error);
    }
  }
}

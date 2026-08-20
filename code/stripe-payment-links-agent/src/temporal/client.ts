import {
  WithStartWorkflowOperation,
  type Client,
} from "@temporalio/client";
import {
  WorkflowIdConflictPolicy,
  WorkflowIdReusePolicy,
} from "@temporalio/common";
import { classifyTemporalClientFailure } from "@cirqle/orchestration";

import type { StripePaymentLinksIngressConfiguration } from "../config.js";
import {
  STRIPE_PAYMENT_LINKS_DELIVERY_READY_SIGNAL,
  STRIPE_PAYMENT_LINKS_TURN_UPDATE,
  STRIPE_PAYMENT_LINKS_WORKFLOW_NAME,
  type StripePaymentLinksTurnInput,
} from "./contracts.js";

function workflowId(chatId: number): string {
  return `stripe-payment-links:v2:telegram:${chatId}`;
}

export class StripePaymentLinksTemporalClient {
  constructor(
    private readonly client: Client,
    private readonly configuration: StripePaymentLinksIngressConfiguration,
  ) {}

  async submitTurn(
    input: StripePaymentLinksTurnInput,
    beforeDelivery: () => Promise<void>,
  ): Promise<void> {
    const startWorkflowOperation = new WithStartWorkflowOperation(
      STRIPE_PAYMENT_LINKS_WORKFLOW_NAME,
      {
        workflowId: workflowId(input.chatId),
        taskQueue: this.configuration.temporal.taskQueue,
        args: [
          {
            chatId: input.chatId,
            idleTimeoutMs:
              this.configuration.limits.workflowIdleTimeoutMs,
          },
        ],
        workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE,
        workflowIdConflictPolicy: WorkflowIdConflictPolicy.USE_EXISTING,
        memo: { runtime: "stripe-payment-links", source: "telegram" },
        staticSummary: "Durable Stripe Payment Links Telegram conversation",
      },
    );

    try {
      const updateHandle = await this.withRpcDeadline(async () =>
        await this.client.workflow.startUpdateWithStart(
          STRIPE_PAYMENT_LINKS_TURN_UPDATE,
          {
            args: [input],
            updateId: `stripe-payment-links:${input.chatId}:${input.messageId}`,
            waitForStage: "ACCEPTED",
            startWorkflowOperation,
          },
        ),
      );
      await updateHandle.result();
    } catch (error) {
      classifyTemporalClientFailure(error);
    }

    await beforeDelivery();
    try {
      await this.withRpcDeadline(async () =>
        await this.client.workflow
          .getHandle(workflowId(input.chatId))
          .signal(
            STRIPE_PAYMENT_LINKS_DELIVERY_READY_SIGNAL,
            input.messageId,
          ),
      );
    } catch (error) {
      console.warn("stripe_payment_links_delivery_ready_signal_failed", {
        errorName: error instanceof Error ? error.name : "UnknownError",
      });
    }
  }

  private async withRpcDeadline<T>(operation: () => Promise<T>): Promise<T> {
    return await this.client.withDeadline(
      Date.now() + this.configuration.temporal.rpcTimeoutMs,
      operation,
    );
  }
}

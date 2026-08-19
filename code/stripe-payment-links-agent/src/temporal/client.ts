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
  paymentLinkTurnResultSchema,
  type PaymentLinkTurnResult,
} from "../domain.js";
import {
  STRIPE_PAYMENT_LINKS_TURN_UPDATE,
  STRIPE_PAYMENT_LINKS_WORKFLOW_NAME,
  type StripePaymentLinksTurnInput,
} from "./contracts.js";

function workflowId(chatId: number): string {
  return `stripe-payment-links:telegram:${chatId}`;
}

export class StripePaymentLinksTemporalClient {
  constructor(
    private readonly client: Client,
    private readonly configuration: StripePaymentLinksIngressConfiguration,
  ) {}

  async executeTurn(
    input: StripePaymentLinksTurnInput,
  ): Promise<PaymentLinkTurnResult> {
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
      const update = await this.withRpcDeadline(async () =>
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
      return paymentLinkTurnResultSchema.parse(
        await this.withRunDeadline(async () => await update.result()),
      );
    } catch (error) {
      classifyTemporalClientFailure(error);
    }
  }

  private async withRpcDeadline<T>(operation: () => Promise<T>): Promise<T> {
    return await this.client.withDeadline(
      Date.now() + this.configuration.temporal.rpcTimeoutMs,
      operation,
    );
  }

  private async withRunDeadline<T>(operation: () => Promise<T>): Promise<T> {
    return await this.client.withDeadline(
      Date.now() +
        this.configuration.limits.runTimeoutMs +
        this.configuration.temporal.rpcTimeoutMs,
      operation,
    );
  }
}

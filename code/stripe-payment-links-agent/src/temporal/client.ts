import { setTimeout as delay } from "node:timers/promises";

import {
  WithStartWorkflowOperation,
  type Client,
  type WorkflowHandle,
} from "@temporalio/client";
import {
  defaultPayloadConverter,
  fromPayloadsAtIndex,
  WorkflowIdConflictPolicy,
  WorkflowIdReusePolicy,
} from "@temporalio/common";
import { classifyTemporalClientFailure } from "@cirqle/orchestration";
import { z } from "zod";

import type { StripePaymentLinksIngressConfiguration } from "../config.js";
import {
  STRIPE_AGENT_DELIVERY_READY_SIGNAL,
  STRIPE_AGENT_TURN_UPDATE,
  STRIPE_AGENT_WORKFLOW_NAME,
  type StripeAgentRunProgress,
  type StripePaymentLinksTurnInput,
} from "./contracts.js";

const stripeAgentRunProgressSchema = z.discriminatedUnion("kind", [
  z
    .object({ kind: z.literal("tool_started"), toolName: z.string().min(1) })
    .strict(),
  z
    .object({ kind: z.literal("tool_finished"), toolName: z.string().min(1) })
    .strict(),
]);
const stripeAgentProgressHeartbeatSchema = z
  .object({
    messageId: z.number().int().positive(),
    events: z
      .array(
        z
          .object({
            sequence: z.number().int().positive(),
            progress: stripeAgentRunProgressSchema,
          })
          .strict(),
      )
      .max(100),
  })
  .strict();

const PROGRESS_POLL_INTERVAL_MS = 1_000;
const STRIPE_AGENT_ACTIVITY_NAME = "processStripeAgentTurn";

function workflowId(chatId: number): string {
  return `stripe-agent:v1:telegram:${chatId}`;
}

export class StripePaymentLinksTemporalClient {
  constructor(
    private readonly client: Client,
    private readonly configuration: StripePaymentLinksIngressConfiguration,
  ) {}

  async submitTurn(
    input: StripePaymentLinksTurnInput,
    beforeDelivery: () => Promise<void>,
    progress?: (progress: StripeAgentRunProgress) => void,
  ): Promise<void> {
    const startWorkflowOperation = new WithStartWorkflowOperation(
      STRIPE_AGENT_WORKFLOW_NAME,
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
        memo: { runtime: "stripe-agent", source: "telegram" },
        staticSummary: "Durable Stripe Agent Telegram conversation",
      },
    );

    try {
      const updateHandle = await this.withRpcDeadline(async () =>
        await this.client.workflow.startUpdateWithStart(
          STRIPE_AGENT_TURN_UPDATE,
          {
            args: [input],
            updateId: `stripe-agent:${input.chatId}:${input.messageId}`,
            waitForStage: "ACCEPTED",
            startWorkflowOperation,
          },
        ),
      );
      const progressPolling = new AbortController();
      const polling = progress
        ? this.pollProgress(
            await startWorkflowOperation.workflowHandle(),
            input.messageId,
            progress,
            progressPolling.signal,
          )
        : undefined;
      try {
        await updateHandle.result();
      } finally {
        progressPolling.abort();
        await polling;
      }
    } catch (error) {
      classifyTemporalClientFailure(error);
    }

    await beforeDelivery();
    try {
      await this.withRpcDeadline(async () =>
        await this.client.workflow
          .getHandle(workflowId(input.chatId))
          .signal(
            STRIPE_AGENT_DELIVERY_READY_SIGNAL,
            input.messageId,
          ),
      );
    } catch (error) {
      console.warn("stripe_agent_delivery_ready_signal_failed", {
        errorName: error instanceof Error ? error.name : "UnknownError",
      });
    }
  }

  private async pollProgress(
    workflow: WorkflowHandle,
    messageId: number,
    progress: (progress: StripeAgentRunProgress) => void,
    signal: AbortSignal,
  ): Promise<void> {
    let processedSequence = 0;
    while (!signal.aborted) {
      await delay(PROGRESS_POLL_INTERVAL_MS, undefined, { signal }).catch(
        () => undefined,
      );
      if (signal.aborted) return;
      try {
        const description = await this.client.withAbortSignal(
          signal,
          async () =>
            await this.withRpcDeadline(
              async () => await workflow.describe(),
            ),
        );
        const activity = description.raw.pendingActivities?.find(
          candidate =>
            candidate.activityType?.name === STRIPE_AGENT_ACTIVITY_NAME,
        );
        const payloads = activity?.heartbeatDetails?.payloads;
        if (!payloads?.length) continue;
        const parsed = stripeAgentProgressHeartbeatSchema.safeParse(
          fromPayloadsAtIndex(defaultPayloadConverter, 0, payloads),
        );
        if (!parsed.success || parsed.data.messageId !== messageId) continue;
        for (const event of parsed.data.events) {
          if (event.sequence <= processedSequence) continue;
          processedSequence = event.sequence;
          progress(event.progress);
        }
      } catch {
        if (signal.aborted) return;
      }
    }
  }

  private async withRpcDeadline<T>(operation: () => Promise<T>): Promise<T> {
    return await this.client.withDeadline(
      Date.now() + this.configuration.temporal.rpcTimeoutMs,
      operation,
    );
  }
}

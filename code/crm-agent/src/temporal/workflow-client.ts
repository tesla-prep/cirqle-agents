import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import {
  WithStartWorkflowOperation,
  WorkflowExecutionAlreadyStartedError,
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
import { directRequestExecutionResultSchema } from "../direct-request.js";

import type { CrmTemporalConfiguration } from "../config.js";
import { crmResultSchema, type CrmResult } from "../contracts.js";
import type {
  CrmRunProgressSink,
  CrmRunResult,
} from "../runtime.js";
import {
  CRM_APPROVED_OUTCOME_WORKFLOW_NAME,
  CRM_MCP_CONVERSATION_WORKFLOW_NAME,
  CRM_RECONCILIATION_WORKFLOW_NAME,
  CRM_REVIEW_MESSAGE_UPDATE,
  CRM_TELEGRAM_CONVERSATION_WORKFLOW_NAME,
  CRM_TELEGRAM_TURN_UPDATE,
  type CrmApprovedOutcomeWorkflowInput,
  type CrmMcpConversationWorkflowInput,
  type CrmTelegramTurnInput,
  type ReviewUpdateResult,
  type TelegramReviewInput,
} from "./workflow-contracts.js";

const crmRunResultSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("terminal"), result: crmResultSchema }).strict(),
  z
    .object({
      kind: z.literal("conversation"),
      message: z.string().min(1),
      workedMs: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("direct"),
      result: directRequestExecutionResultSchema,
    })
    .strict(),
]);

const crmRunProgressSchema = z.discriminatedUnion("kind", [
  z
    .object({ kind: z.literal("tool_started"), toolName: z.string().min(1) })
    .strict(),
  z
    .object({ kind: z.literal("tool_finished"), toolName: z.string().min(1) })
    .strict(),
]);

const crmRunProgressHeartbeatSchema = z
  .object({
    messageId: z.number().int().positive(),
    events: z
      .array(
        z
          .object({
            sequence: z.number().int().positive(),
            progress: crmRunProgressSchema,
          })
          .strict(),
      )
      .max(100),
  })
  .strict();
const reviewUpdateResultSchema = z
  .object({
    handled: z.boolean(),
    message: z.string().min(1).optional(),
    finalizedTelegramMessageIds: z
      .array(z.number().int().positive())
      .max(100)
      .optional(),
  })
  .strict();

const TELEGRAM_PROGRESS_POLL_INTERVAL_MS = 1_000;
const TELEGRAM_ACTIVITY_NAME = "processTelegramTurn";

function approvedWorkflowId(input: CrmApprovedOutcomeWorkflowInput): string {
  const identity = createHash("sha256")
    .update(input.clientId)
    .update("\0")
    .update(input.outcome.outcomeId)
    .digest("hex");
  return `crm:approved:${identity}`;
}

function mcpConversationWorkflowId(
  input: CrmMcpConversationWorkflowInput,
): string {
  const identity = createHash("sha256")
    .update(input.clientId)
    .update("\0")
    .update(input.requestId)
    .digest("hex");
  return `crm:mcp:${identity}`;
}

function telegramWorkflowId(chatId: number): string {
  return `crm:telegram:${chatId}`;
}

export class CrmTemporalClient {
  constructor(
    private readonly client: Client,
    private readonly configuration: CrmTemporalConfiguration,
    private readonly runTimeoutMs: number,
  ) {}

  async ensureReconciliationStarted(
    intervalMs: number,
    telegramChatId: number,
  ): Promise<void> {
    try {
      await this.withRpcDeadline(async () =>
        await this.client.workflow.start(CRM_RECONCILIATION_WORKFLOW_NAME, {
          workflowId: "crm:reconciliation",
          taskQueue: this.configuration.crmTaskQueue,
          args: [{ intervalMs, telegramChatId }],
          workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE,
          workflowIdConflictPolicy: WorkflowIdConflictPolicy.FAIL,
          memo: { runtime: "crm", source: "gbrain_reconciliation" },
          staticSummary: "Five-minute GBrain CRM reconciliation",
        }),
      );
    } catch (error) {
      if (error instanceof WorkflowExecutionAlreadyStartedError) return;
      classifyTemporalClientFailure(error);
    }
  }

  async executeTelegramReviewMessage(
    input: TelegramReviewInput,
  ): Promise<ReviewUpdateResult> {
    const handle = this.client.workflow.getHandle("crm:reconciliation");
    try {
      const parsed = reviewUpdateResultSchema.parse(
        await this.withRunDeadline(async () =>
          await handle.executeUpdate(CRM_REVIEW_MESSAGE_UPDATE, {
            args: [input],
            updateId: `crm:review:${input.chatId}:${input.messageId}`,
          }),
        ),
      );
      const result: ReviewUpdateResult = { handled: parsed.handled };
      if (parsed.message !== undefined) result.message = parsed.message;
      if (parsed.finalizedTelegramMessageIds !== undefined) {
        result.finalizedTelegramMessageIds =
          parsed.finalizedTelegramMessageIds;
      }
      return result;
    } catch (error) {
      classifyTemporalClientFailure(error);
    }
  }

  async executeMcpConversation(
    input: CrmMcpConversationWorkflowInput,
  ): Promise<CrmRunResult> {
    const workflowId = mcpConversationWorkflowId(input);
    let handle: WorkflowHandle;
    try {
      handle = await this.withRpcDeadline(async () =>
        await this.client.workflow.start(CRM_MCP_CONVERSATION_WORKFLOW_NAME, {
          workflowId,
          taskQueue: this.configuration.crmTaskQueue,
          args: [input],
          workflowIdReusePolicy:
            WorkflowIdReusePolicy.ALLOW_DUPLICATE_FAILED_ONLY,
          workflowIdConflictPolicy: WorkflowIdConflictPolicy.FAIL,
          memo: { runtime: "crm", source: "mcp" },
          staticSummary: "Durable CRM conversation turn",
        }),
      );
    } catch (error) {
      if (!(error instanceof WorkflowExecutionAlreadyStartedError)) {
        classifyTemporalClientFailure(error);
      }
      handle = this.client.workflow.getHandle(workflowId);
    }

    try {
      return crmRunResultSchema.parse(
        await this.withRunDeadline(async () => await handle.result()),
      );
    } catch (error) {
      classifyTemporalClientFailure(error);
    }
  }

  async executeApprovedOutcome(
    input: CrmApprovedOutcomeWorkflowInput,
  ): Promise<CrmResult> {
    const workflowId = approvedWorkflowId(input);
    let handle: WorkflowHandle;
    try {
      handle = await this.withRpcDeadline(async () =>
        await this.client.workflow.start(CRM_APPROVED_OUTCOME_WORKFLOW_NAME, {
          workflowId,
          taskQueue: this.configuration.crmTaskQueue,
          args: [input],
          workflowIdReusePolicy:
            WorkflowIdReusePolicy.ALLOW_DUPLICATE_FAILED_ONLY,
          workflowIdConflictPolicy: WorkflowIdConflictPolicy.FAIL,
          memo: { runtime: "crm", source: "approved_agent" },
          staticSummary: "Durable approved CRM outcome",
        }),
      );
    } catch (error) {
      if (!(error instanceof WorkflowExecutionAlreadyStartedError)) {
        classifyTemporalClientFailure(error);
      }
      handle = this.client.workflow.getHandle(workflowId);
    }

    try {
      return crmResultSchema.parse(
        await this.withRunDeadline(async () => await handle.result()),
      );
    } catch (error) {
      classifyTemporalClientFailure(error);
    }
  }

  async executeTelegramTurn(
    input: CrmTelegramTurnInput,
    idleTimeoutMs: number,
    progress?: CrmRunProgressSink,
  ): Promise<CrmRunResult> {
    const startWorkflowOperation = new WithStartWorkflowOperation(
      CRM_TELEGRAM_CONVERSATION_WORKFLOW_NAME,
      {
        workflowId: telegramWorkflowId(input.chatId),
        taskQueue: this.configuration.crmTaskQueue,
        args: [{ chatId: input.chatId, idleTimeoutMs }],
        workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE,
        workflowIdConflictPolicy: WorkflowIdConflictPolicy.USE_EXISTING,
        memo: { runtime: "crm", source: "telegram" },
        staticSummary: "Durable CRM Telegram conversation",
      },
    );

    try {
      const updateHandle = await this.withRpcDeadline(async () =>
        await this.client.workflow.startUpdateWithStart(
          CRM_TELEGRAM_TURN_UPDATE,
          {
            args: [input],
            updateId: `crm:telegram:${input.chatId}:${input.messageId}`,
            waitForStage: "ACCEPTED",
            startWorkflowOperation,
          },
        ),
      );
      const workflowHandle = await startWorkflowOperation.workflowHandle();
      const progressPolling = new AbortController();
      const polling = progress
        ? this.pollTelegramProgress(
            workflowHandle,
            input.messageId,
            progress,
            progressPolling.signal,
          )
        : undefined;
      try {
        return crmRunResultSchema.parse(
          await this.withRunDeadline(async () => await updateHandle.result()),
        );
      } finally {
        progressPolling.abort();
        await polling;
      }
    } catch (error) {
      classifyTemporalClientFailure(error);
    }
  }

  private async pollTelegramProgress(
    workflow: WorkflowHandle,
    messageId: number,
    progress: CrmRunProgressSink,
    signal: AbortSignal,
  ): Promise<void> {
    let processedSequence = 0;
    while (!signal.aborted) {
      await delay(TELEGRAM_PROGRESS_POLL_INTERVAL_MS, undefined, {
        signal,
      }).catch(() => undefined);
      if (signal.aborted) return;
      try {
        const description = await this.client.withAbortSignal(
          signal,
          async () => await this.withRpcDeadline(async () => await workflow.describe()),
        );
        const activity = description.raw.pendingActivities?.find(
          candidate => candidate.activityType?.name === TELEGRAM_ACTIVITY_NAME,
        );
        const payloads = activity?.heartbeatDetails?.payloads;
        if (!payloads?.length) continue;
        const parsed = crmRunProgressHeartbeatSchema.safeParse(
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
      Date.now() + this.configuration.rpcTimeoutMs,
      operation,
    );
  }

  private async withRunDeadline<T>(operation: () => Promise<T>): Promise<T> {
    return await this.client.withDeadline(
      Date.now() + this.runTimeoutMs + this.configuration.rpcTimeoutMs,
      operation,
    );
  }
}

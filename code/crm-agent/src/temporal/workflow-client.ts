import { createHash } from "node:crypto";

import {
  WithStartWorkflowOperation,
  WorkflowExecutionAlreadyStartedError,
  type Client,
  type WorkflowHandle,
} from "@temporalio/client";
import {
  WorkflowIdConflictPolicy,
  WorkflowIdReusePolicy,
} from "@temporalio/common";
import { classifyTemporalClientFailure } from "@cirqle/orchestration";
import { z } from "zod";

import type { CrmTemporalConfiguration } from "../config.js";
import { crmResultSchema, type CrmResult } from "../contracts.js";
import type { CrmRunResult } from "../runtime.js";
import {
  CRM_APPROVED_OUTCOME_WORKFLOW_NAME,
  CRM_TELEGRAM_CONVERSATION_WORKFLOW_NAME,
  CRM_TELEGRAM_TURN_UPDATE,
  type CrmApprovedOutcomeWorkflowInput,
  type CrmTelegramTurnInput,
} from "./workflow-contracts.js";

const crmRunResultSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("terminal"), result: crmResultSchema }).strict(),
  z
    .object({ kind: z.literal("conversation"), message: z.string().min(1) })
    .strict(),
]);

function approvedWorkflowId(input: CrmApprovedOutcomeWorkflowInput): string {
  const identity = createHash("sha256")
    .update(input.clientId)
    .update("\0")
    .update(input.outcome.outcomeId)
    .digest("hex");
  return `crm:approved:${identity}`;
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
      return crmRunResultSchema.parse(
        await this.withRunDeadline(async () =>
          await this.client.workflow.executeUpdateWithStart(
            CRM_TELEGRAM_TURN_UPDATE,
            {
              args: [input],
              updateId: `crm:telegram:${input.chatId}:${input.messageId}`,
              startWorkflowOperation,
            },
          ),
        ),
      );
    } catch (error) {
      classifyTemporalClientFailure(error);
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

import { createHash } from "node:crypto";

import {
  WithStartWorkflowOperation,
  WorkflowExecutionAlreadyStartedError,
  type Client,
} from "@temporalio/client";
import {
  WorkflowIdConflictPolicy,
  WorkflowIdReusePolicy,
} from "@temporalio/common";
import { classifyTemporalClientFailure } from "@cirqle/orchestration";
import { z } from "zod";

import type { TemporalConfiguration } from "../config.js";
import { deliveryIdSchema, type RunId } from "./identifiers.js";
import {
  INVOICE_CANCELLATION_SIGNAL,
  INVOICE_DELIVERY_READY_SIGNAL,
  INVOICE_TURN_UPDATE,
  INVOICE_WORKFLOW_NAME,
  type McpInvoiceTurnInput,
  type TelegramInvoiceTurnInput,
  type InvoiceTurnResult,
  type InvoiceWorkflowInput,
} from "./workflow-contracts.js";

const turnResultSchema = z
  .object({
    message: z.string().trim().min(1).max(20_000),
    workedMs: z.number().int().nonnegative(),
    outcome: z.enum([
      "active",
      "completed",
      "not_invoice",
      "operator_required",
    ]),
    deliveryId: deliveryIdSchema.optional(),
  })
  .strict();

function workflowId(runId: RunId): string {
  return `invoice:${runId}`;
}

function mcpUpdateId(actorId: string, requestId: string): string {
  const digest = createHash("sha256")
    .update(actorId)
    .update("\u0000")
    .update(requestId)
    .digest("hex");
  return `invoice:mcp:${digest}`;
}

function parseTurnResult(value: unknown): InvoiceTurnResult {
  const parsed = turnResultSchema.parse(value);
  return {
    message: parsed.message,
    workedMs: parsed.workedMs,
    outcome: parsed.outcome,
    ...(parsed.deliveryId ? { deliveryId: parsed.deliveryId } : {}),
  };
}

export class InvoiceTemporalClient {
  constructor(
    private readonly client: Client,
    private readonly configuration: TemporalConfiguration,
  ) {}

  async submitTurn(
    workflowInput: InvoiceWorkflowInput,
    turn: TelegramInvoiceTurnInput,
    beforeDelivery: () => Promise<void>,
  ): Promise<InvoiceTurnResult> {
    const startWorkflowOperation = new WithStartWorkflowOperation(
      INVOICE_WORKFLOW_NAME,
      {
        workflowId: workflowId(workflowInput.runId),
        taskQueue: this.configuration.invoiceTaskQueue,
        args: [workflowInput],
        workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
        workflowIdConflictPolicy: WorkflowIdConflictPolicy.USE_EXISTING,
        memo: { runId: workflowInput.runId, runtime: "invoice" },
        staticSummary: "Durable Invoice Agent conversation",
      },
    );

    let result: InvoiceTurnResult;
    try {
      const updateHandle = await this.withDeadline(() =>
        this.client.workflow.startUpdateWithStart(INVOICE_TURN_UPDATE, {
          args: [turn],
          updateId: `invoice:${workflowInput.runId}:${turn.messageId}`,
          waitForStage: "ACCEPTED",
          startWorkflowOperation,
        }),
      );
      result = parseTurnResult(await updateHandle.result());
    } catch (error) {
      classifyTemporalClientFailure(error);
    }

    await beforeDelivery();
    try {
      await this.withDeadline(() =>
        this.client.workflow
          .getHandle(workflowId(workflowInput.runId))
          .signal(INVOICE_DELIVERY_READY_SIGNAL, turn.messageId),
      );
    } catch (error) {
      console.warn("invoice_delivery_ready_signal_failed", {
        errorName: error instanceof Error ? error.name : "UnknownError",
      });
    }
    return result;
  }

  async submitMcpTurn(
    workflowInput: InvoiceWorkflowInput,
    turn: McpInvoiceTurnInput,
  ): Promise<InvoiceTurnResult> {
    const updateId = mcpUpdateId(turn.actorId, turn.requestId);
    const startWorkflowOperation = new WithStartWorkflowOperation(
      INVOICE_WORKFLOW_NAME,
      {
        workflowId: workflowId(workflowInput.runId),
        taskQueue: this.configuration.invoiceTaskQueue,
        args: [workflowInput],
        workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
        workflowIdConflictPolicy: WorkflowIdConflictPolicy.USE_EXISTING,
        memo: { runId: workflowInput.runId, runtime: "invoice" },
        staticSummary: "Durable Invoice Agent conversation",
      },
    );

    try {
      const updateHandle = await this.withDeadline(() =>
        this.client.workflow.startUpdateWithStart(INVOICE_TURN_UPDATE, {
          args: [turn],
          updateId,
          waitForStage: "ACCEPTED",
          startWorkflowOperation,
        }),
      );
      return parseTurnResult(await updateHandle.result());
    } catch (error) {
      if (error instanceof WorkflowExecutionAlreadyStartedError) {
        try {
          const replay = this.client.workflow
            .getHandle(workflowId(workflowInput.runId))
            .getUpdateHandle(updateId);
          return parseTurnResult(await replay.result());
        } catch (replayError) {
          classifyTemporalClientFailure(replayError);
        }
      }
      classifyTemporalClientFailure(error);
    }
  }

  async cancel(runId: RunId): Promise<void> {
    try {
      await this.withDeadline(() =>
        this.client.workflow
          .getHandle(workflowId(runId))
          .signal(INVOICE_CANCELLATION_SIGNAL),
      );
    } catch (error) {
      classifyTemporalClientFailure(error);
    }
  }

  private async withDeadline<T>(operation: () => Promise<T>): Promise<T> {
    return await this.client.withDeadline(
      Date.now() + this.configuration.rpcTimeoutMs,
      operation,
    );
  }
}

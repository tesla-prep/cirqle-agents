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
import {
  deliveryIdSchema,
  inputRevisionIdSchema,
  runIdSchema,
  snapshotIdSchema,
} from "./identifiers.js";
import {
  INVOICE_CANCELLATION_SIGNAL,
  INVOICE_DELIVERY_READY_SIGNAL,
  INVOICE_TURN_UPDATE,
  INVOICE_WORKFLOW_NAME,
  type McpInvoiceTurnInput,
  type TelegramInvoiceTurnInput,
  type InvoiceTurnResult,
  type InvoiceWorkflowInput,
  type InvoiceRevisionReference,
} from "./workflow-contracts.js";

const invoiceReferenceSchema = z
  .object({
    runId: runIdSchema,
    snapshotId: snapshotIdSchema,
    inputRevisionId: inputRevisionIdSchema,
  })
  .strict();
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
    invoiceReference: invoiceReferenceSchema.optional(),
  })
  .strict();

function telegramWorkflowId(chatId: number): string {
  return `invoice-agent:v2:telegram:${chatId}`;
}

function mcpWorkflowId(actorId: string, requestId: string): string {
  const digest = createHash("sha256")
    .update(actorId)
    .update("\u0000")
    .update(requestId)
    .digest("hex");
  return `invoice-agent:v2:mcp:${digest}`;
}

function parseTurnResult(value: unknown): InvoiceTurnResult {
  const parsed = turnResultSchema.parse(value);
  return {
    message: parsed.message,
    workedMs: parsed.workedMs,
    outcome: parsed.outcome,
    ...(parsed.deliveryId ? { deliveryId: parsed.deliveryId } : {}),
    ...(parsed.invoiceReference
      ? { invoiceReference: parsed.invoiceReference }
      : {}),
  };
}

export class InvoiceTemporalClient {
  constructor(
    private readonly client: Client,
    private readonly configuration: TemporalConfiguration,
  ) {}

  async submitTurn(
    workflowInput: Extract<InvoiceWorkflowInput, { channel: "telegram" }>,
    turn: TelegramInvoiceTurnInput,
    beforeDelivery: () => Promise<void>,
  ): Promise<InvoiceTurnResult> {
    const startWorkflowOperation = new WithStartWorkflowOperation(
      INVOICE_WORKFLOW_NAME,
      {
        workflowId: telegramWorkflowId(workflowInput.chatId),
        taskQueue: this.configuration.invoiceTaskQueue,
        args: [workflowInput],
        workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE,
        workflowIdConflictPolicy: WorkflowIdConflictPolicy.USE_EXISTING,
        memo: { runtime: "invoice", source: "telegram" },
        staticSummary: "Durable Invoice Agent conversation",
      },
    );

    let result: InvoiceTurnResult;
    try {
      const updateHandle = await this.withDeadline(() =>
        this.client.workflow.startUpdateWithStart(INVOICE_TURN_UPDATE, {
          args: [turn],
          updateId: `invoice-agent:${workflowInput.chatId}:${turn.messageId}`,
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
          .getHandle(telegramWorkflowId(workflowInput.chatId))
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
    workflowInput: Extract<InvoiceWorkflowInput, { channel: "mcp" }>,
    turn: McpInvoiceTurnInput,
  ): Promise<InvoiceTurnResult> {
    const durableWorkflowId = mcpWorkflowId(turn.actorId, turn.requestId);
    const updateId = `${durableWorkflowId}:turn`;
    const startWorkflowOperation = new WithStartWorkflowOperation(
      INVOICE_WORKFLOW_NAME,
      {
        workflowId: durableWorkflowId,
        taskQueue: this.configuration.invoiceTaskQueue,
        args: [workflowInput],
        workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
        workflowIdConflictPolicy: WorkflowIdConflictPolicy.USE_EXISTING,
        memo: { runtime: "invoice", source: "mcp" },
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
            .getHandle(durableWorkflowId)
            .getUpdateHandle(updateId);
          return parseTurnResult(await replay.result());
        } catch (replayError) {
          classifyTemporalClientFailure(replayError);
        }
      }
      classifyTemporalClientFailure(error);
    }
  }

  async cancel(
    chatId: number,
    invoiceReference: InvoiceRevisionReference,
  ): Promise<void> {
    try {
      await this.withDeadline(() =>
        this.client.workflow
          .getHandle(telegramWorkflowId(chatId))
          .signal(INVOICE_CANCELLATION_SIGNAL, invoiceReference),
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

import {
  WorkflowExecutionAlreadyStartedError,
  type Client,
} from "@temporalio/client";
import {
  WorkflowIdConflictPolicy,
  WorkflowIdReusePolicy,
} from "@temporalio/common";
import { z } from "zod";

import type { TemporalConfiguration } from "../config.js";
import {
  commandIdSchema,
  inputRevisionIdSchema,
  runIdSchema,
  snapshotIdSchema,
  type ApprovalId,
  type CommandId,
  type InputRevisionId,
  type RunId,
  type SnapshotId,
} from "../durable-runs/identifiers.js";
import {
  INVOICE_WORKFLOW_NAME,
  INVOICE_WORKFLOW_QUERY,
  INVOICE_WORKFLOW_SIGNALS,
  type InvoiceWorkflowInput,
  type InvoiceWorkflowStatus,
} from "./invoice-workflow-contracts.js";

const workflowStatusSchema = z
  .object({
    runId: runIdSchema,
    state: z.enum([
      "queued",
      "analyzing",
      "awaiting_clarification",
      "awaiting_approval",
      "creating_draft",
      "completed",
      "not_invoice",
      "cancelled",
      "operator_required",
      "failed",
    ]),
    snapshotId: snapshotIdSchema,
    inputRevisionId: inputRevisionIdSchema,
    nextAction: z.enum([
      "wait",
      "clarify",
      "approve_or_reject",
      "draft_in_progress",
      "none",
      "operator",
    ]),
  })
  .strict();

export type TemporalInvoiceClientErrorCode =
  | "auth"
  | "invalid_state"
  | "not_found"
  | "timeout"
  | "unavailable";

export class TemporalInvoiceClientError extends Error {
  readonly code: TemporalInvoiceClientErrorCode;

  constructor(code: TemporalInvoiceClientErrorCode) {
    super(`Temporal invoice client failed: ${code}.`);
    this.name = "TemporalInvoiceClientError";
    this.code = code;
  }
}

function workflowId(runId: RunId): string {
  return `invoice:${runId}`;
}

async function withTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new TemporalInvoiceClientError("timeout"));
    }, timeoutMs);
    timer.unref();
  });

  try {
    return await Promise.race([operation, timeout]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

function classifyTemporalClientFailure(error: unknown): never {
  if (error instanceof TemporalInvoiceClientError) {
    throw error;
  }
  if (error instanceof Error && error.name === "WorkflowNotFoundError") {
    throw new TemporalInvoiceClientError("not_found");
  }
  const errorText = error instanceof Error ? `${error.name} ${error.message}` : "";
  if (/401|403|unauthenticated|permission denied/i.test(errorText)) {
    throw new TemporalInvoiceClientError("auth");
  }
  if (/deadline|timeout|timed out/i.test(errorText)) {
    throw new TemporalInvoiceClientError("timeout");
  }
  if (/invalid argument|failed precondition/i.test(errorText)) {
    throw new TemporalInvoiceClientError("invalid_state");
  }
  throw new TemporalInvoiceClientError("unavailable");
}

export class InvoiceTemporalClient {
  private readonly client: Client;
  private readonly configuration: TemporalConfiguration;

  constructor(client: Client, configuration: TemporalConfiguration) {
    this.client = client;
    this.configuration = configuration;
  }

  async start(input: InvoiceWorkflowInput): Promise<void> {
    try {
      await withTimeout(
        this.client.workflow.start(INVOICE_WORKFLOW_NAME, {
          workflowId: workflowId(input.runId),
          taskQueue: this.configuration.invoiceTaskQueue,
          args: [input],
          workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
          workflowIdConflictPolicy: WorkflowIdConflictPolicy.FAIL,
          memo: {
            runId: input.runId,
            runtime: "invoice",
            status: "queued",
          },
          staticSummary: "Durable invoice processing",
        }),
        this.configuration.rpcTimeoutMs,
      );
    } catch (error) {
      if (error instanceof WorkflowExecutionAlreadyStartedError) {
        return;
      }
      classifyTemporalClientFailure(error);
    }
  }

  async signalClarification(input: {
    runId: RunId;
    commandId: CommandId;
    snapshotId: SnapshotId;
    inputRevisionId: InputRevisionId;
  }): Promise<void> {
    await this.signal(input.runId, INVOICE_WORKFLOW_SIGNALS.clarification, {
      commandId: commandIdSchema.parse(input.commandId),
      snapshotId: snapshotIdSchema.parse(input.snapshotId),
      inputRevisionId: inputRevisionIdSchema.parse(input.inputRevisionId),
    });
  }

  async signalApproval(input: {
    runId: RunId;
    commandId: CommandId;
    approvalId: ApprovalId;
  }): Promise<void> {
    await this.signal(input.runId, INVOICE_WORKFLOW_SIGNALS.approval, {
      commandId: input.commandId,
      approvalId: input.approvalId,
    });
  }

  async signalRejection(runId: RunId, commandId: CommandId): Promise<void> {
    await this.signal(runId, INVOICE_WORKFLOW_SIGNALS.rejection, { commandId });
  }

  async signalCancellation(runId: RunId, commandId: CommandId): Promise<void> {
    await this.signal(runId, INVOICE_WORKFLOW_SIGNALS.cancellation, {
      commandId,
    });
  }

  async status(runId: RunId): Promise<InvoiceWorkflowStatus> {
    try {
      const result = await withTimeout(
        this.client.workflow
          .getHandle(workflowId(runId))
          .query(INVOICE_WORKFLOW_QUERY),
        this.configuration.rpcTimeoutMs,
      );
      return workflowStatusSchema.parse(result);
    } catch (error) {
      classifyTemporalClientFailure(error);
    }
  }

  private async signal(
    runId: RunId,
    signalName: string,
    payload: object,
  ): Promise<void> {
    try {
      await withTimeout(
        this.client.workflow.getHandle(workflowId(runId)).signal(
          signalName,
          payload,
        ),
        this.configuration.rpcTimeoutMs,
      );
    } catch (error) {
      classifyTemporalClientFailure(error);
    }
  }
}

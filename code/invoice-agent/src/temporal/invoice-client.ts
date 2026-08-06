import {
  WorkflowExecutionAlreadyStartedError,
  isGrpcDeadlineError,
  isGrpcServiceError,
  type Client,
} from "@temporalio/client";
import {
  WorkflowNotFoundError,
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
} from "../invoice-snapshots/identifiers.js";
import {
  INVOICE_WORKFLOW_NAME,
  INVOICE_WORKFLOW_NEXT_ACTIONS,
  INVOICE_WORKFLOW_QUERY,
  INVOICE_WORKFLOW_SIGNALS,
  INVOICE_WORKFLOW_STATES,
  type InvoiceWorkflowInput,
  type InvoiceWorkflowStatus,
} from "./invoice-workflow-contracts.js";

const workflowStatusSchema = z
  .object({
    runId: runIdSchema,
    state: z.enum(INVOICE_WORKFLOW_STATES),
    snapshotId: snapshotIdSchema,
    inputRevisionId: inputRevisionIdSchema,
    nextAction: z.enum(INVOICE_WORKFLOW_NEXT_ACTIONS),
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

const GRPC_STATUS = {
  invalidArgument: 3,
  permissionDenied: 7,
  failedPrecondition: 9,
  unauthenticated: 16,
} as const;

function grpcStatusCode(error: unknown): number | undefined {
  let current = error;
  while (current instanceof Error) {
    if (isGrpcServiceError(current)) {
      return current.code;
    }
    current = (current as Error & { cause?: unknown }).cause;
  }
  return undefined;
}

function classifyTemporalClientFailure(error: unknown): never {
  if (error instanceof TemporalInvoiceClientError) {
    throw error;
  }
  if (error instanceof WorkflowNotFoundError) {
    throw new TemporalInvoiceClientError("not_found");
  }
  if (isGrpcDeadlineError(error)) {
    throw new TemporalInvoiceClientError("timeout");
  }
  const status = grpcStatusCode(error);
  if (
    status === GRPC_STATUS.unauthenticated ||
    status === GRPC_STATUS.permissionDenied
  ) {
    throw new TemporalInvoiceClientError("auth");
  }
  if (
    status === GRPC_STATUS.invalidArgument ||
    status === GRPC_STATUS.failedPrecondition
  ) {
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
    await this.startWithReusePolicy(
      input,
      WorkflowIdReusePolicy.REJECT_DUPLICATE,
    );
  }

  async recover(input: InvoiceWorkflowInput): Promise<void> {
    await this.startWithReusePolicy(
      input,
      WorkflowIdReusePolicy.ALLOW_DUPLICATE_FAILED_ONLY,
    );
  }

  private async startWithReusePolicy(
    input: InvoiceWorkflowInput,
    workflowIdReusePolicy: WorkflowIdReusePolicy,
  ): Promise<void> {
    try {
      await this.withDeadline(() =>
        this.client.workflow.start(INVOICE_WORKFLOW_NAME, {
          workflowId: workflowId(input.runId),
          taskQueue: this.configuration.invoiceTaskQueue,
          args: [input],
          workflowIdReusePolicy,
          workflowIdConflictPolicy: WorkflowIdConflictPolicy.FAIL,
          memo: {
            runId: input.runId,
            runtime: "invoice",
          },
          staticSummary: "Durable invoice processing",
        }),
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
      const result = await this.withDeadline(() =>
        this.client.workflow
          .getHandle(workflowId(runId))
        .query(INVOICE_WORKFLOW_QUERY),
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
      await this.withDeadline(() =>
        this.client.workflow.getHandle(workflowId(runId)).signal(
          signalName,
          payload,
        ),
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

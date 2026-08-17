import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { TemporalClientError } from "@cirqle/orchestration";

import type { InvoiceMcpIngressConfiguration } from "../config.js";
import { InvoiceHttpError } from "../invoice/http-client.js";
import { InvoiceIngressClient } from "../invoice/ingress-client.js";
import type { OpenRunResponse } from "../invoice/contracts.js";
import type { RunId } from "../invoice/identifiers.js";
import type {
  InvoiceRunOwner,
  McpInvoiceActorIdentity,
} from "../invoice/source-identity.js";
import { InvoiceTemporalClient } from "../invoice/workflow-client.js";
import type {
  InvoiceWorkflowNextAction,
  InvoiceWorkflowState,
} from "../invoice/workflow-contracts.js";
import { boundedInvoiceText, InvoiceInputError } from "../invoice-input.js";
import type { PaymentDraftProvider } from "../payment-draft-domain.js";

const STATUS_POLL_INTERVAL_MS = 2_000;

/**
 * GBrain replays a command when its key repeats, so a retry of the same
 * logical attempt has to produce the same key. Deriving it from the attempt
 * beats asking the calling model to remember one.
 */
function commandRequestId(parts: readonly string[]): string {
  const digest = createHash("sha256").update(parts.join("\u0000")).digest("hex");
  return `cmd_${digest.slice(0, 48)}`;
}

export type InvoiceMcpFailureCode =
  | "busy"
  | "invalid_input"
  | "invalid_state"
  | "not_found"
  | "unavailable";

export class InvoiceMcpError extends Error {
  readonly code: InvoiceMcpFailureCode;

  constructor(code: InvoiceMcpFailureCode, message: string) {
    super(message);
    this.name = "InvoiceMcpError";
    this.code = code;
  }
}

export interface InvoiceMcpRunState {
  runId: string;
  state: InvoiceWorkflowState;
  nextAction: InvoiceWorkflowNextAction;
}

export interface InvoiceMcpRunReport extends InvoiceMcpRunState {
  messages: readonly string[];
}

/**
 * GBrain and Temporal already answer with codes; this only decides which of
 * them the calling model can act on and which are ours to fix.
 */
function mcpFailure(error: unknown): InvoiceMcpError {
  if (error instanceof InvoiceMcpError) {
    return error;
  }
  if (error instanceof InvoiceInputError) {
    return new InvoiceMcpError(
      "invalid_input",
      "The invoice text is empty or exceeds the configured size.",
    );
  }
  if (error instanceof InvoiceHttpError) {
    if (error.code === "not_found") {
      return new InvoiceMcpError(
        "not_found",
        "No invoice run with that ID belongs to this caller.",
      );
    }
    if (error.code === "conflict") {
      return new InvoiceMcpError(
        "invalid_state",
        "The invoice run is not in a state that accepts this call.",
      );
    }
    if (error.code === "invalid_input") {
      return new InvoiceMcpError(
        "invalid_input",
        "GBrain rejected the request payload.",
      );
    }
  }
  if (error instanceof TemporalClientError && error.code === "not_found") {
    return new InvoiceMcpError(
      "not_found",
      "No invoice run with that ID belongs to this caller.",
    );
  }
  return new InvoiceMcpError(
    "unavailable",
    "The invoice service is temporarily unavailable. Retry the same call later.",
  );
}

export class InvoiceMcpApplication {
  private readonly configuration: InvoiceMcpIngressConfiguration;
  private readonly invoiceApi: InvoiceIngressClient;
  private readonly temporal: InvoiceTemporalClient;

  constructor(
    configuration: InvoiceMcpIngressConfiguration,
    invoiceApi: InvoiceIngressClient,
    temporal: InvoiceTemporalClient,
  ) {
    this.configuration = configuration;
    this.invoiceApi = invoiceApi;
    this.temporal = temporal;
  }

  async submitInvoice(input: {
    actorId: string;
    requestId?: string;
    text?: string;
    attachment?: { mediaType: string; bytes: Buffer };
    supplementalText?: string;
    provider?: PaymentDraftProvider;
  }): Promise<InvoiceMcpRunState> {
    try {
      const identity = this.identity(
        input.actorId,
        input.requestId ?? randomUUID(),
      );
      const source = input.attachment
        ? await this.invoiceApi.createAttachmentSource(
            identity,
            input.attachment,
            input.provider,
            input.supplementalText
              ? this.bounded(input.supplementalText)
              : undefined,
          )
        : await this.invoiceApi.createTextSource(
            identity,
            this.bounded(input.text ?? ""),
            input.provider,
          );
      if (source.status === "busy") {
        throw new InvoiceMcpError(
          "busy",
          "This caller already has an open invoice run. Finish or cancel it first.",
        );
      }
      try {
        await this.temporal.start({
          runId: source.runId,
          snapshotId: source.snapshotId,
          inputRevisionId: source.inputRevisionId,
          ...(source.draftProvider ? { draftProvider: source.draftProvider } : {}),
          idleTimeoutMs: this.configuration.limits.workflowIdleTimeoutMs,
        });
        return await this.runState(source.runId);
      } catch (error) {
        // The run exists from here on. Losing its ID would strand the caller
        // behind `busy` with nothing to cancel, so it goes out with the error.
        const failure = mcpFailure(error);
        throw new InvoiceMcpError(
          failure.code,
          `${failure.message} The run is ${source.runId}; read it with get_invoice_status.`,
        );
      }
    } catch (error) {
      throw mcpFailure(error);
    }
  }

  async answerClarification(input: {
    actorId: string;
    runId: string;
    text: string;
    requestId?: string;
  }): Promise<InvoiceMcpRunState> {
    try {
      const clarification = await this.invoiceApi.appendClarification({
        runId: input.runId as RunId,
        identity: this.identity(
          input.actorId,
          input.requestId ?? commandRequestId(["clarify", input.runId, input.text]),
        ),
        text: boundedInvoiceText(
          input.text,
          Math.min(this.configuration.limits.maxTextCharacters, 5_000),
        ),
      });
      await this.temporal.signalClarification(clarification);
      return await this.runState(input.runId as RunId);
    } catch (error) {
      throw mcpFailure(error);
    }
  }

  async choosePaymentProvider(input: {
    actorId: string;
    runId: string;
    provider: PaymentDraftProvider;
    requestId?: string;
  }): Promise<InvoiceMcpRunState> {
    try {
      const recorded = await this.invoiceApi.recordCommand({
        runId: input.runId as RunId,
        identity: this.identity(
          input.actorId,
          input.requestId ?? commandRequestId(["provider", input.runId, input.provider]),
        ),
        kind: "provider",
        provider: input.provider,
      });
      if (recorded.kind !== "provider") {
        throw new Error("Recorded provider command has an unsupported kind.");
      }
      await this.temporal.signalProviderSelection({
        runId: input.runId as RunId,
        commandId: recorded.commandId,
        snapshotId: recorded.snapshotId,
        inputRevisionId: recorded.inputRevisionId,
        provider: recorded.provider,
      });
      return await this.runState(input.runId as RunId);
    } catch (error) {
      throw mcpFailure(error);
    }
  }

  async cancelRun(input: {
    actorId: string;
    runId: string;
    requestId?: string;
  }): Promise<InvoiceMcpRunState> {
    try {
      await this.recoverQueuedRun(input.actorId);
      const recorded = await this.invoiceApi.recordCommand({
        runId: input.runId as RunId,
        identity: this.identity(
          input.actorId,
          input.requestId ?? commandRequestId(["cancel", input.runId]),
        ),
        kind: "cancel",
      });
      if (recorded.kind !== "cancel") {
        throw new Error("Recorded cancel command has an unsupported kind.");
      }
      await this.temporal.signalCancellation(
        input.runId as RunId,
        recorded.commandId,
      );
      return await this.runState(input.runId as RunId);
    } catch (error) {
      throw mcpFailure(error);
    }
  }

  /**
   * Waits out `analyzing` so a caller polling from a chat does not have to.
   * Returns as soon as the run needs the caller again, or on the deadline.
   */
  async readRun(input: {
    actorId: string;
    runId?: string;
    waitForChangeMs?: number;
  }): Promise<InvoiceMcpRunReport | { runId: null }> {
    try {
      const owner: InvoiceRunOwner = { channel: "mcp", actorId: input.actorId };
      const open = await this.recoverQueuedRun(input.actorId);
      const runId = (input.runId ??
        (open.status === "open" ? open.runId : undefined)) as
        | RunId
        | undefined;
      if (!runId) {
        return { runId: null };
      }
      // Ownership is GBrain's to enforce; ask it before reading Temporal, so an
      // unknown caller cannot learn a run's state by guessing its ID.
      const stored = await this.invoiceApi.listMessages({ runId, owner });
      const deadline =
        Date.now() +
        Math.min(
          input.waitForChangeMs ?? 0,
          this.configuration.limits.statusWaitMs,
        );

      let status = await this.temporal.status(runId);
      while (status.nextAction === "wait" && Date.now() < deadline) {
        await delay(STATUS_POLL_INTERVAL_MS);
        status = await this.temporal.status(runId);
      }

      const messages =
        status.state === stored.state
          ? stored.messages
          : (await this.invoiceApi.listMessages({ runId, owner })).messages;
      return {
        runId,
        state: status.state,
        nextAction: status.nextAction,
        messages: messages.map((message) => message.text),
      };
    } catch (error) {
      throw mcpFailure(error);
    }
  }

  private identity(
    actorId: string,
    requestId: string,
  ): McpInvoiceActorIdentity {
    return { channel: "mcp", actorId, requestId };
  }

  /**
   * Telegram restarts a queued run on the next inbound message. Without the
   * same step an MCP run whose Temporal start failed after GBrain created it
   * stays open forever: status and cancel both reach a workflow that is not
   * there, and every new submit answers busy.
   */
  private async recoverQueuedRun(actorId: string): Promise<OpenRunResponse> {
    const open = await this.invoiceApi.findOpenInvoiceRun({
      channel: "mcp",
      actorId,
    });
    if (open.status === "open" && open.state === "queued") {
      await this.temporal.recover({
        runId: open.runId,
        snapshotId: open.snapshotId,
        inputRevisionId: open.inputRevisionId,
        ...(open.draftProvider ? { draftProvider: open.draftProvider } : {}),
        idleTimeoutMs: this.configuration.limits.workflowIdleTimeoutMs,
      });
    }
    return open;
  }

  private bounded(text: string): string {
    return boundedInvoiceText(
      text,
      this.configuration.limits.maxTextCharacters,
    );
  }

  private async runState(runId: RunId): Promise<InvoiceMcpRunState> {
    const status = await this.temporal.status(runId);
    return {
      runId,
      state: status.state,
      nextAction: status.nextAction,
    };
  }
}

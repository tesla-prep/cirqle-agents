import { TemporalClientError } from "@cirqle/orchestration";

import type { InvoiceIngressConfiguration } from "./config.js";
import {
  InvoiceIngressClient,
  type OpenInvoiceRun,
} from "./invoice/ingress-client.js";
import type {
  InvoiceSourceIdentity,
  TelegramInvoiceActorIdentity,
} from "./invoice/source-identity.js";
import { InvoiceHttpError } from "./invoice/http-client.js";
import {
  authorizeTelegramSender,
  boundedInvoiceText,
  InvoiceInputError,
} from "./invoice-input.js";
import { InvoiceConversationRuntime } from "./invoice-conversation-runtime.js";
import { InvoiceTemporalClient } from "./invoice/workflow-client.js";
import type {
  InvoiceWorkflowState,
  InvoiceWorkflowStatus,
} from "./invoice/workflow-contracts.js";
import { isInvoiceWorkflowCancellable } from "./invoice/state.js";
import {
  downloadTelegramInvoiceMedia,
  readLocalInvoiceMedia,
  removeLocalInvoiceMedia,
  TelegramMediaError,
} from "./telegram-media.js";
import type { TelegramInboundMessage } from "./telegram-inbound-message.js";
import type { InvoiceTelegramReply } from "./telegram-bot.js";
import {
  paymentDraftProviderFromText,
  paymentDraftProviders,
  type PaymentDraftProvider,
} from "./payment-draft-domain.js";

type InvoiceCommand = "reject" | "status" | "cancel";
type ParsedInvoiceCommand = { command: InvoiceCommand };

export type InvoiceIngressResult =
  | { kind: "accepted"; message?: string; workedMs?: number }
  | { kind: "chat"; message: string; workedMs: number }
  | { kind: "clarification_accepted" }
  | { kind: "provider_accepted"; provider: PaymentDraftProvider }
  | { kind: "command_accepted"; command: "reject" | "cancel" }
  | { kind: "status"; status: InvoiceWorkflowStatus }
  | { kind: "no_active_run" }
  | { kind: "draft_in_progress" }
  | { kind: "invalid_state"; state: InvoiceWorkflowState }
  | {
      kind: "provider_selection_required";
      providers: readonly PaymentDraftProvider[];
    }
  | { kind: "access_denied" }
  | { kind: "busy" }
  | { kind: "input_error"; code: "empty" | "size" | "type" }
  | { kind: "technical_error"; code: "auth" | "timeout" | "unavailable" };

function telegramActorId(message: TelegramInboundMessage): number {
  if (message.senderTelegramUserId === undefined) {
    throw new InvoiceInputError("access_denied");
  }
  return message.senderTelegramUserId;
}

function parseCommand(message: TelegramInboundMessage): ParsedInvoiceCommand | undefined {
  if (message.content.kind !== "text") {
    return undefined;
  }
  const match = /^\/(reject|status|cancel)(?:@[A-Za-z0-9_]+)?(?:\s+(\S+))?$/.exec(
    message.content.text.trim(),
  );
  const command = match?.[1] as InvoiceCommand | undefined;
  return command && !match?.[2] ? { command } : undefined;
}

function telegramActorIdentity(
  message: TelegramInboundMessage,
  actorId: number,
): TelegramInvoiceActorIdentity {
  return {
    channel: "telegram",
    updateId: message.updateId,
    messageId: message.messageId,
    chatId: message.chatId,
    actorId,
  };
}

function telegramSourceIdentity(
  message: TelegramInboundMessage,
  actorId: number,
): InvoiceSourceIdentity {
  return { ...telegramActorIdentity(message, actorId), sentAt: message.sentAt };
}

function requestedPaymentDraftProvider(
  message: TelegramInboundMessage,
): PaymentDraftProvider | undefined {
  const text = message.content.kind === "text"
    ? message.content.text
    : message.content.caption;
  return text ? paymentDraftProviderFromText(text) : undefined;
}

function mapIngressError(error: unknown): InvoiceIngressResult {
  if (error instanceof InvoiceInputError) {
    if (error.code === "access_denied") {
      return { kind: "access_denied" };
    }
    return {
      kind: "input_error",
      code: error.code === "text_empty" ? "empty" : "size",
    };
  }
  if (error instanceof TelegramMediaError) {
    if (error.code === "download") {
      return { kind: "technical_error", code: "unavailable" };
    }
    return {
      kind: "input_error",
      code: error.code === "type" ? "type" : "size",
    };
  }
  if (error instanceof InvoiceHttpError) {
    if (error.code === "auth") {
      return { kind: "technical_error", code: "auth" };
    }
    if (error.code === "timeout") {
      return { kind: "technical_error", code: "timeout" };
    }
    if (error.code === "conflict" || error.code === "invalid_input") {
      return { kind: "busy" };
    }
    return { kind: "technical_error", code: "unavailable" };
  }
  if (error instanceof TemporalClientError) {
    if (error.code === "auth") {
      return { kind: "technical_error", code: "auth" };
    }
    if (error.code === "timeout") {
      return { kind: "technical_error", code: "timeout" };
    }
    if (error.code === "invalid_state" || error.code === "not_found") {
      return { kind: "technical_error", code: "unavailable" };
    }
  }
  return { kind: "technical_error", code: "unavailable" };
}

export class InvoiceIngressApplication {
  private readonly configuration: InvoiceIngressConfiguration;
  private readonly invoiceApi: InvoiceIngressClient;
  private readonly temporal: InvoiceTemporalClient;
  private readonly conversation: InvoiceConversationRuntime;

  constructor(
    configuration: InvoiceIngressConfiguration,
    invoiceApi: InvoiceIngressClient,
    temporal: InvoiceTemporalClient,
    conversation: InvoiceConversationRuntime,
  ) {
    this.configuration = configuration;
    this.invoiceApi = invoiceApi;
    this.temporal = temporal;
    this.conversation = conversation;
  }

  async handle(message: TelegramInboundMessage): Promise<InvoiceIngressResult> {
    try {
      authorizeTelegramSender(message, this.configuration.allowedTelegramUserIds);
      const actorId = telegramActorId(message);
      const command = parseCommand(message);
      const openRun = await this.invoiceApi.findOpenInvoiceRun({
        channel: "telegram",
        updateId: message.updateId,
        chatId: message.chatId,
        actorId,
      });

      if (openRun.status === "open" && openRun.state === "queued") {
        await this.temporal.recover({
          runId: openRun.runId,
          snapshotId: openRun.snapshotId,
          inputRevisionId: openRun.inputRevisionId,
          ...(openRun.draftProvider
            ? { draftProvider: openRun.draftProvider }
            : {}),
          idleTimeoutMs: this.configuration.limits.workflowIdleTimeoutMs,
        });
        if (!command && openRun.matchesSourceUpdate) {
          return { kind: "accepted" };
        }
      }

      if (command) {
        if (openRun.status === "none") {
          return { kind: "no_active_run" };
        }
        return await this.handleCommand(message, openRun, actorId, command);
      }

      if (openRun.status === "open") {
        if (openRun.state === "awaiting_provider") {
          return await this.handleProviderSelection(message, openRun, actorId);
        }
        return await this.handleOpenRunMessage(message, openRun, actorId);
      }

      // Only a message with no run behind it can be small talk. Inside an open
      // run every message is an answer the workflow is already waiting for, and
      // an attachment is always invoice work, so neither reaches the model.
      if (message.content.kind === "text") {
        const frontDoor = await this.conversation.handle(
          boundedInvoiceText(
            message.content.text,
            this.configuration.limits.maxTextCharacters,
          ),
          async () => {
            const started = await this.startRun(message, actorId);
            return started.kind === "busy" ? "busy" : "started";
          },
        );
        if (frontDoor.kind === "chat") {
          return {
            kind: "chat",
            message: frontDoor.message,
            workedMs: frontDoor.workedMs,
          };
        }
        if (frontDoor.kind === "started") {
          return frontDoor.outcome === "busy"
            ? { kind: "busy" }
            : {
                kind: "accepted",
                workedMs: frontDoor.workedMs,
                ...(frontDoor.message ? { message: frontDoor.message } : {}),
              };
        }
      }

      return await this.startRun(message, actorId);
    } catch (error) {
      return mapIngressError(error);
    }
  }

  private async startRun(
    message: TelegramInboundMessage,
    actorId: number,
  ): Promise<InvoiceIngressResult> {
    const draftProvider = requestedPaymentDraftProvider(message);
    const identity = telegramSourceIdentity(message, actorId);
    const source =
      message.content.kind === "text"
        ? await this.invoiceApi.createTextSource(
            identity,
            boundedInvoiceText(
              message.content.text,
              this.configuration.limits.maxTextCharacters,
            ),
            draftProvider,
          )
        : await this.createAttachmentSource(message, identity, draftProvider);
    if (source.status === "busy") {
      return { kind: "busy" };
    }
    await this.temporal.start({
      runId: source.runId,
      snapshotId: source.snapshotId,
      inputRevisionId: source.inputRevisionId,
      ...(source.draftProvider ? { draftProvider: source.draftProvider } : {}),
      idleTimeoutMs: this.configuration.limits.workflowIdleTimeoutMs,
    });
    return { kind: "accepted" };
  }

  private async createAttachmentSource(
    message: TelegramInboundMessage,
    identity: InvoiceSourceIdentity,
    draftProvider?: PaymentDraftProvider,
  ) {
    if (message.content.kind === "text") {
      throw new TelegramMediaError("type");
    }
    const localMedia = await downloadTelegramInvoiceMedia({
      message,
      botToken: this.configuration.telegramBotToken,
      maxBytes: this.configuration.limits.maxMediaBytes,
    });
    try {
      const supplementalText = message.content.caption?.trim()
        ? boundedInvoiceText(
            message.content.caption,
            this.configuration.limits.maxTextCharacters,
          )
        : undefined;
      return await this.invoiceApi.createAttachmentSource(
        identity,
        {
          mediaType: localMedia.mediaType,
          bytes: await readLocalInvoiceMedia(localMedia),
        },
        draftProvider,
        supplementalText,
      );
    } finally {
      await removeLocalInvoiceMedia(localMedia.directory).catch(() => undefined);
    }
  }

  private async handleProviderSelection(
    message: TelegramInboundMessage,
    openRun: OpenInvoiceRun,
    actorId: number,
  ): Promise<InvoiceIngressResult> {
    if (message.content.kind !== "text") {
      return {
        kind: "provider_selection_required",
        providers: paymentDraftProviders,
      };
    }
    const provider = paymentDraftProviderFromText(message.content.text);
    if (!provider) {
      return {
        kind: "provider_selection_required",
        providers: paymentDraftProviders,
      };
    }
    const recorded = await this.invoiceApi.recordCommand({
      runId: openRun.runId,
      identity: telegramActorIdentity(message, actorId),
      kind: "provider",
      provider,
    });
    if (recorded.kind !== "provider") {
      throw new Error("Recorded provider command has an unsupported kind.");
    }
    await this.temporal.signalProviderSelection({
      runId: openRun.runId,
      commandId: recorded.commandId,
      snapshotId: recorded.snapshotId,
      inputRevisionId: recorded.inputRevisionId,
      provider: recorded.provider,
    });
    return { kind: "provider_accepted", provider: recorded.provider };
  }

  private async handleOpenRunMessage(
    message: TelegramInboundMessage,
    openRun: OpenInvoiceRun,
    actorId: number,
  ): Promise<InvoiceIngressResult> {
    if (
      message.content.kind !== "text" ||
      openRun.state !== "awaiting_clarification"
    ) {
      return openRun.state === "creating_draft"
        ? { kind: "draft_in_progress" }
        : { kind: "busy" };
    }
    const clarification = await this.invoiceApi.appendClarification({
      runId: openRun.runId,
      identity: telegramActorIdentity(message, actorId),
      text: boundedInvoiceText(
        message.content.text,
        Math.min(this.configuration.limits.maxTextCharacters, 5_000),
      ),
    });
    await this.temporal.signalClarification(clarification);
    return { kind: "clarification_accepted" };
  }

  private async handleCommand(
    message: TelegramInboundMessage,
    openRun: OpenInvoiceRun,
    actorId: number,
    parsed: ParsedInvoiceCommand,
  ): Promise<InvoiceIngressResult> {
    const command = parsed.command;
    if (command === "status") {
      return {
        kind: "status",
        status: await this.temporal.status(openRun.runId),
      };
    }
    if (
      (command === "cancel" || command === "reject") &&
      !isInvoiceWorkflowCancellable(openRun.state)
    ) {
      return openRun.state === "creating_draft"
        ? { kind: "draft_in_progress" }
        : { kind: "invalid_state", state: openRun.state };
    }
    const recorded = await this.invoiceApi.recordCommand({
      runId: openRun.runId,
      identity: telegramActorIdentity(message, actorId),
      kind: command,
    });

    if (recorded.kind === "reject") {
      await this.temporal.signalRejection(openRun.runId, recorded.commandId);
      return { kind: "command_accepted", command: "reject" };
    }
    if (recorded.kind === "cancel") {
      await this.temporal.signalCancellation(openRun.runId, recorded.commandId);
      return { kind: "command_accepted", command: "cancel" };
    }
    throw new Error("Recorded invoice command has an unsupported kind.");
  }
}

const stateLabels: Readonly<Record<InvoiceWorkflowState, string>> = {
  queued: "queued",
  analyzing: "being analyzed",
  awaiting_clarification: "waiting for your clarification",
  awaiting_provider: "waiting for your bank choice",
  creating_draft: "creating the draft",
  completed: "completed",
  not_invoice: "not an invoice",
  cancelled: "cancelled",
  operator_required: "waiting for an operator",
  failed: "failed",
};

// The signature goes on replies the agent actually produced. A deterministic
// reply such as busy or access denied never ran the model, so signing it would
// report work that did not happen.
export function invoiceIngressResultToTelegramReply(
  result: InvoiceIngressResult,
): InvoiceTelegramReply | undefined {
  switch (result.kind) {
    case "accepted": {
      const message =
        result.message ??
        "Invoice accepted. The result will arrive in a separate message.";
      return result.workedMs === undefined
        ? { message }
        : { message, workedMs: result.workedMs };
    }
    case "chat":
      return { message: result.message, workedMs: result.workedMs };
    case "clarification_accepted":
      return { message: "Clarification accepted." };
    case "provider_accepted":
      return { message: `Bank ${result.provider} selected. Creating the draft.` };
    case "command_accepted":
      return result.command === "reject"
          ? { message: "Invoice rejected." }
          : undefined;
    case "status":
      return { message: `Invoice status: ${stateLabels[result.status.state]}.` };
    case "no_active_run":
      return { message: "There is no active invoice in this chat." };
    case "draft_in_progress":
      return {
        message:
          "The draft is already being created and cannot be cancelled automatically.",
      };
    case "invalid_state":
      return {
        message: `That command is unavailable: the invoice is ${stateLabels[result.state]}.`,
      };
    case "provider_selection_required":
      return {
        message: `Tell me which bank should hold the draft: ${result.providers.join(", ")}. A plain sentence works.`,
      };
    case "access_denied":
      return { message: "You do not have access to the Invoice Agent." };
    case "busy":
      return {
        message:
          "This chat already has an invoice in progress. Finish or cancel that run first.",
      };
    case "input_error":
      return {
        message:
          result.code === "type"
            ? "Supported files are PDF, JPEG, PNG, and WEBP within the configured size limit."
            : "The message is empty or larger than the allowed size.",
      };
    case "technical_error":
      return {
        message:
          result.code === "auth"
            ? "The request could not be authorized. Please contact an operator."
            : result.code === "timeout"
              ? "The service did not answer in time. Send the same request again later."
              : "The service is temporarily unavailable. Send the same request again later.",
      };
  }
}

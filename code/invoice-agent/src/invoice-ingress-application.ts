import { TemporalClientError } from "@cirqle/orchestration";

import type { InvoiceIngressConfiguration } from "./config.js";
import {
  InvoiceIngressClient,
  type OpenInvoiceRun,
} from "./invoice/ingress-client.js";
import { InvoiceHttpError } from "./invoice/http-client.js";
import type {
  InvoiceSourceIdentity,
  TelegramInvoiceActorIdentity,
} from "./invoice/source-identity.js";
import {
  authorizeTelegramSender,
  boundedInvoiceText,
  InvoiceInputError,
} from "./invoice-input.js";
import type { InvoiceWorkflowState } from "./invoice/workflow-contracts.js";
import { InvoiceTemporalClient } from "./invoice/workflow-client.js";
import type { InvoiceTelegramReply } from "./telegram-bot.js";
import type { TelegramInboundMessage } from "./telegram-inbound-message.js";
import {
  downloadTelegramInvoiceMedia,
  readLocalInvoiceMedia,
  removeLocalInvoiceMedia,
  TelegramMediaError,
} from "./telegram-media.js";

type InvoiceCommand = "reject" | "status" | "cancel";

export type InvoiceIngressResult =
  | { kind: "accepted"; silent: true }
  | { kind: "command_accepted"; command: "reject" | "cancel" }
  | { kind: "status"; state: InvoiceWorkflowState }
  | { kind: "no_active_run" }
  | { kind: "draft_in_progress" }
  | { kind: "invalid_state"; state: InvoiceWorkflowState }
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

function parseCommand(message: TelegramInboundMessage): InvoiceCommand | undefined {
  if (message.content.kind !== "text") return undefined;
  const match = /^\/(reject|status|cancel)(?:@[A-Za-z0-9_]+)?(?:\s+(\S+))?$/.exec(
    message.content.text.trim(),
  );
  return !match?.[2] ? (match?.[1] as InvoiceCommand | undefined) : undefined;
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

function mapIngressError(error: unknown): InvoiceIngressResult {
  if (error instanceof InvoiceInputError) {
    if (error.code === "access_denied") return { kind: "access_denied" };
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
    if (error.code === "auth") return { kind: "technical_error", code: "auth" };
    if (error.code === "timeout") {
      return { kind: "technical_error", code: "timeout" };
    }
    if (error.code === "conflict" || error.code === "invalid_input") {
      return { kind: "busy" };
    }
    return { kind: "technical_error", code: "unavailable" };
  }
  if (error instanceof TemporalClientError) {
    if (error.code === "auth") return { kind: "technical_error", code: "auth" };
    if (error.code === "timeout") {
      return { kind: "technical_error", code: "timeout" };
    }
  }
  return { kind: "technical_error", code: "unavailable" };
}

export class InvoiceIngressApplication {
  constructor(
    private readonly configuration: InvoiceIngressConfiguration,
    private readonly invoiceApi: InvoiceIngressClient,
    private readonly temporal: InvoiceTemporalClient,
  ) {}

  async handle(
    message: TelegramInboundMessage,
    beforeDelivery: () => Promise<void> = async () => undefined,
  ): Promise<InvoiceIngressResult> {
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

      if (command) {
        if (openRun.status === "none") return { kind: "no_active_run" };
        return await this.handleCommand(message, openRun, actorId, command);
      }
      if (openRun.status === "open") {
        if (openRun.state === "queued" || openRun.state === "analyzing") {
          return await this.submitTurn(
            message,
            openRun,
            actorId,
            beforeDelivery,
          );
        }
        return openRun.state === "creating_draft"
          ? { kind: "draft_in_progress" }
          : { kind: "busy" };
      }
      return await this.startRun(message, actorId, beforeDelivery);
    } catch (error) {
      return mapIngressError(error);
    }
  }

  private async startRun(
    message: TelegramInboundMessage,
    actorId: number,
    beforeDelivery: () => Promise<void>,
  ): Promise<InvoiceIngressResult> {
    const identity = telegramSourceIdentity(message, actorId);
    const source =
      message.content.kind === "text"
        ? await this.invoiceApi.createTextSource(
            identity,
            boundedInvoiceText(
              message.content.text,
              this.configuration.limits.maxTextCharacters,
            ),
          )
        : await this.createAttachmentSource(message, identity);
    if (source.status === "busy") return { kind: "busy" };
    await this.temporal.submitTurn(
      {
        channel: "telegram",
        runId: source.runId,
        snapshotId: source.snapshotId,
        inputRevisionId: source.inputRevisionId,
        chatId: message.chatId,
        idleTimeoutMs: this.configuration.limits.workflowIdleTimeoutMs,
      },
      {
        channel: "telegram",
        chatId: message.chatId,
        messageId: message.messageId,
        senderUserId: actorId,
        text: this.conversationText(message),
      },
      beforeDelivery,
    );
    return { kind: "accepted", silent: true };
  }

  private async submitTurn(
    message: TelegramInboundMessage,
    openRun: OpenInvoiceRun,
    actorId: number,
    beforeDelivery: () => Promise<void>,
  ): Promise<InvoiceIngressResult> {
    if (message.content.kind !== "text") return { kind: "busy" };
    await this.temporal.submitTurn(
      {
        channel: "telegram",
        runId: openRun.runId,
        snapshotId: openRun.snapshotId,
        inputRevisionId: openRun.inputRevisionId,
        chatId: message.chatId,
        idleTimeoutMs: this.configuration.limits.workflowIdleTimeoutMs,
      },
      {
        channel: "telegram",
        chatId: message.chatId,
        messageId: message.messageId,
        senderUserId: actorId,
        text: boundedInvoiceText(
          message.content.text,
          this.configuration.limits.maxTextCharacters,
        ),
      },
      beforeDelivery,
    );
    return { kind: "accepted", silent: true };
  }

  private async createAttachmentSource(
    message: TelegramInboundMessage,
    identity: InvoiceSourceIdentity,
  ) {
    if (message.content.kind === "text") throw new TelegramMediaError("type");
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
        supplementalText,
      );
    } finally {
      await removeLocalInvoiceMedia(localMedia.directory).catch(() => undefined);
    }
  }

  private conversationText(message: TelegramInboundMessage): string {
    if (message.content.kind === "text") {
      return boundedInvoiceText(
        message.content.text,
        this.configuration.limits.maxTextCharacters,
      );
    }
    if (message.content.caption?.trim()) {
      return boundedInvoiceText(
        message.content.caption,
        this.configuration.limits.maxTextCharacters,
      );
    }
    return "Analyze the attached invoice and prepare a payment draft.";
  }

  private async handleCommand(
    message: TelegramInboundMessage,
    openRun: OpenInvoiceRun,
    actorId: number,
    command: InvoiceCommand,
  ): Promise<InvoiceIngressResult> {
    if (command === "status") return { kind: "status", state: openRun.state };
    if (openRun.state !== "queued" && openRun.state !== "analyzing") {
      return openRun.state === "creating_draft"
        ? { kind: "draft_in_progress" }
        : { kind: "invalid_state", state: openRun.state };
    }
    await this.invoiceApi.recordCommand({
      runId: openRun.runId,
      identity: telegramActorIdentity(message, actorId),
      kind: command,
    });
    await this.temporal.cancel(openRun.runId);
    return { kind: "command_accepted", command };
  }
}

const stateLabels: Readonly<Record<InvoiceWorkflowState, string>> = {
  queued: "queued",
  analyzing: "in an active conversation",
  creating_draft: "creating the draft",
  completed: "completed",
  not_invoice: "not an invoice",
  cancelled: "cancelled",
  operator_required: "waiting for an operator",
  failed: "failed",
};

export function invoiceIngressResultToTelegramReply(
  result: InvoiceIngressResult,
): InvoiceTelegramReply | undefined {
  switch (result.kind) {
    case "accepted":
      return undefined;
    case "command_accepted":
      return result.command === "reject"
        ? { message: "Invoice rejected." }
        : undefined;
    case "status":
      return { message: `Invoice status: ${stateLabels[result.state]}.` };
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

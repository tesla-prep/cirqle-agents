import { TemporalClientError } from "@cirqle/orchestration";

import type { InvoiceIngressConfiguration } from "./config.js";
import {
  InvoiceIngressClient,
  type OpenInvoiceRun,
} from "./invoice/ingress-client.js";
import { InvoiceHttpError } from "./invoice/http-client.js";
import {
  authorizeTelegramSender,
  boundedInvoiceText,
  InvoiceInputError,
} from "./invoice-input.js";
import { InvoiceTemporalClient } from "./invoice/workflow-client.js";
import type {
  InvoiceWorkflowState,
  InvoiceWorkflowStatus,
} from "./invoice/workflow-contracts.js";
import { isInvoiceWorkflowCancellable } from "./invoice/state.js";
import {
  downloadTelegramInvoiceMedia,
  removeLocalInvoiceMedia,
  TelegramMediaError,
} from "./telegram-media.js";
import type { TelegramInboundMessage } from "./telegram-inbound-message.js";
import {
  paymentDraftProviderSchema,
  type PaymentDraftProvider,
} from "./payment-draft-domain.js";

type InvoiceCommand = "approve" | "reject" | "status" | "cancel";
type ParsedInvoiceCommand =
  | { command: "approve"; provider: PaymentDraftProvider }
  | { command: "reject" | "status" | "cancel" }
  | { command: "approval_provider_invalid" };

export type InvoiceIngressResult =
  | { kind: "accepted" }
  | { kind: "clarification_accepted" }
  | { kind: "command_accepted"; command: Exclude<InvoiceCommand, "status"> }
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
  const match = /^\/(approve|reject|status|cancel)(?:@[A-Za-z0-9_]+)?(?:\s+(\S+))?$/.exec(
    message.content.text.trim(),
  );
  const command = match?.[1] as InvoiceCommand | undefined;
  if (!command) return undefined;
  const argument = match?.[2];
  if (command !== "approve") return argument ? undefined : { command };
  const provider = paymentDraftProviderSchema.safeParse(argument);
  return provider.success
    ? { command: "approve", provider: provider.data }
    : { command: "approval_provider_invalid" };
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

  constructor(
    configuration: InvoiceIngressConfiguration,
    invoiceApi: InvoiceIngressClient,
    temporal: InvoiceTemporalClient,
  ) {
    this.configuration = configuration;
    this.invoiceApi = invoiceApi;
    this.temporal = temporal;
  }

  async handle(message: TelegramInboundMessage): Promise<InvoiceIngressResult> {
    try {
      authorizeTelegramSender(message, this.configuration.allowedTelegramUserIds);
      const actorId = telegramActorId(message);
      const command = parseCommand(message);
      const openRun = await this.invoiceApi.findOpenInvoiceRun({
        updateId: message.updateId,
        chatId: message.chatId,
        actorId,
      });

      if (openRun.status === "open" && openRun.state === "queued") {
        await this.temporal.recover({
          runId: openRun.runId,
          snapshotId: openRun.snapshotId,
          inputRevisionId: openRun.inputRevisionId,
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
        if (
          command.command === "approval_provider_invalid" ||
          (command.command === "approve" &&
            !this.configuration.enabledPaymentDraftProviders.has(command.provider))
        ) {
          return {
            kind: "provider_selection_required",
            providers: [...this.configuration.enabledPaymentDraftProviders],
          };
        }
        return await this.handleCommand(message, openRun, actorId, command);
      }

      if (openRun.status === "open") {
        return await this.handleOpenRunMessage(message, openRun, actorId);
      }

      return await this.startRun(message);
    } catch (error) {
      return mapIngressError(error);
    }
  }

  private async startRun(
    message: TelegramInboundMessage,
  ): Promise<InvoiceIngressResult> {
    const source =
      message.content.kind === "text"
        ? await this.invoiceApi.createTextSource(
            message,
            boundedInvoiceText(
              message.content.text,
              this.configuration.limits.maxTextCharacters,
            ),
          )
        : await this.createAttachmentSource(message);
    if (source.status === "busy") {
      return { kind: "busy" };
    }
    await this.temporal.start({
      runId: source.runId,
      snapshotId: source.snapshotId,
      inputRevisionId: source.inputRevisionId,
      idleTimeoutMs: this.configuration.limits.workflowIdleTimeoutMs,
    });
    return { kind: "accepted" };
  }

  private async createAttachmentSource(message: TelegramInboundMessage) {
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
        message,
        localMedia,
        supplementalText,
      );
    } finally {
      await removeLocalInvoiceMedia(localMedia.directory).catch(() => undefined);
    }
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
      updateId: message.updateId,
      messageId: message.messageId,
      chatId: message.chatId,
      actorId,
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
    parsed: Exclude<ParsedInvoiceCommand, { command: "approval_provider_invalid" }>,
  ): Promise<InvoiceIngressResult> {
    const command = parsed.command;
    if (command === "status") {
      return {
        kind: "status",
        status: await this.temporal.status(openRun.runId),
      };
    }
    if (command === "approve" && openRun.state !== "awaiting_approval") {
      return { kind: "invalid_state", state: openRun.state };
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
      kind: command,
      ...(parsed.command === "approve" ? { provider: parsed.provider } : {}),
      updateId: message.updateId,
      messageId: message.messageId,
      chatId: message.chatId,
      actorId,
    });

    if (recorded.kind === "approve") {
      await this.temporal.signalApproval({
        runId: openRun.runId,
        commandId: recorded.commandId,
        approvalId: recorded.approvalId,
        provider: recorded.provider,
      });
      return { kind: "command_accepted", command: "approve" };
    }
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
  queued: "в очереди",
  analyzing: "анализируется",
  awaiting_clarification: "ожидает уточнения",
  awaiting_approval: "ожидает подтверждения",
  creating_draft: "создаётся черновик",
  completed: "завершён",
  not_invoice: "не является инвойсом",
  cancelled: "отменён",
  operator_required: "нужна проверка оператора",
  failed: "завершён с ошибкой",
};

export function invoiceIngressResultToTelegramReply(
  result: InvoiceIngressResult,
): string {
  switch (result.kind) {
    case "accepted":
      return "Инвойс принят в обработку. Результат придёт отдельным сообщением.";
    case "clarification_accepted":
      return "Уточнение принято.";
    case "command_accepted":
      return result.command === "approve"
        ? "Подтверждение принято."
        : result.command === "reject"
          ? "Инвойс отклонён."
          : "Команда отмены принята.";
    case "status":
      return `Статус инвойса: ${stateLabels[result.status.state]}.`;
    case "no_active_run":
      return "Активного инвойса в этом чате нет.";
    case "draft_in_progress":
      return "Создание черновика уже выполняется и не может быть отменено автоматически.";
    case "invalid_state":
      return `Команда недоступна: инвойс сейчас ${stateLabels[result.state]}.`;
    case "provider_selection_required":
      return result.providers.length > 0
        ? `Укажите банк явно: ${result.providers.map((provider) => `/approve ${provider}`).join(", ")}.`
        : "Создание платёжных объектов сейчас отключено для всех банков.";
    case "access_denied":
      return "Доступ к Invoice Agent не разрешён.";
    case "busy":
      return "В этом чате уже обрабатывается инвойс. Завершите или отмените текущий запуск.";
    case "input_error":
      return result.code === "type"
        ? "Поддерживаются PDF, JPEG, PNG и WEBP в пределах настроенного размера."
        : "Сообщение пустое или превышает допустимый размер.";
    case "technical_error":
      return result.code === "auth"
        ? "Не удалось авторизовать запрос. Обратитесь к оператору."
        : result.code === "timeout"
          ? "Сервис не ответил вовремя. Повторите тот же запрос позже."
          : "Сервис временно недоступен. Повторите тот же запрос позже.";
  }
}

import { MaxTurnsExceededError } from "@openai/agents";

import {
  AttachmentIngressError,
  AttachmentUploader,
  type RemoteInvoiceAttachment,
} from "./attachment-uploader.js";
import { ClarificationStore } from "./clarification-store.js";
import type { InvoiceAgentConfiguration } from "./config.js";
import {
  type AnalyzeInvoiceInput,
  type InvoiceData,
  type InvoiceSource,
} from "./invoice-domain.js";
import {
  attachmentInvoiceSource,
  authorizeTelegramSender,
  boundedInvoiceText,
  createAnalyzeInvoiceInput,
  createInputRevisionId,
  serializeAgentInput,
  textInvoiceSource,
  InvoiceInputError,
} from "./invoice-input.js";
import { createInvoiceRecognitionAgent } from "./invoice-recognition-agent.js";
import {
  InvoiceAgentRuntime,
  InvoiceEvidenceError,
  type ValidatedInvoiceRun,
} from "./invoice-runtime.js";
import {
  McpIntegrationError,
  type InvoiceMcpConnections,
} from "./mcp-clients.js";
import type { TransferReasonOption } from "./revolut-draft-domain.js";
import {
  RevolutDraftWorkflow,
  type RevolutDraftWorkflowResult,
} from "./revolut-draft-workflow.js";
import { BoundedRunQueue, RunQueueError } from "./run-queue.js";
import {
  downloadTelegramInvoiceMedia,
  removeLocalInvoiceMedia,
  TelegramMediaError,
  type LocalInvoiceMedia,
} from "./telegram-media.js";
import type { TelegramInboundMessage } from "./telegram-inbound-message.js";

export type InvoiceApplicationResult =
  | RevolutDraftWorkflowResult
  | { kind: "needs_clarification"; questions: string[] }
  | { kind: "not_invoice" }
  | { kind: "cancelled" }
  | { kind: "draft_in_progress" }
  | { kind: "access_denied" }
  | { kind: "busy" }
  | { kind: "input_error"; code: "empty" | "size" | "type" }
  | { kind: "technical_error"; code: "auth" | "timeout" | "unavailable" };

interface PreparedRun {
  kind: "analysis";
  input: AnalyzeInvoiceInput;
  source: InvoiceSource;
  attachmentOwnership?: "run" | "clarification";
  localMedia?: LocalInvoiceMedia;
}

interface PreparedDraft {
  kind: "draft";
  inputRevisionId: string;
  invoice: InvoiceData;
  source: InvoiceSource;
  transferReasonCode: string;
}

interface InvalidTransferReason {
  kind: "invalid_transfer_reason";
  options: TransferReasonOption[];
}

type PreparedAction = PreparedRun | PreparedDraft | InvalidTransferReason;

function holdsConversationState(result: InvoiceApplicationResult): boolean {
  return (
    result.kind === "needs_clarification" ||
    result.kind === "banking_clarification" ||
    result.kind === "transfer_reason_required"
  );
}

function remoteAttachment(
  source: InvoiceSource,
): RemoteInvoiceAttachment | undefined {
  if (source.type === "text") {
    return undefined;
  }
  return {
    attachmentId: source.attachmentId,
    mediaType: source.mediaType,
    expiresAt: new Date(source.expiresAt),
  };
}

function mapApplicationError(error: unknown): InvoiceApplicationResult {
  if (error instanceof RunQueueError && error.code === "busy") {
    return { kind: "busy" };
  }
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
  if (
    (error instanceof AttachmentIngressError ||
      error instanceof McpIntegrationError) &&
    error.code === "auth"
  ) {
    return { kind: "technical_error", code: "auth" };
  }
  if (
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    (error.status === 401 || error.status === 403)
  ) {
    return { kind: "technical_error", code: "auth" };
  }
  if (
    (error instanceof AttachmentIngressError ||
      error instanceof McpIntegrationError) &&
    error.code === "timeout"
  ) {
    return { kind: "technical_error", code: "timeout" };
  }
  if (error instanceof DOMException && error.name === "AbortError") {
    return { kind: "cancelled" };
  }
  if (error instanceof DOMException && error.name === "TimeoutError") {
    return { kind: "technical_error", code: "timeout" };
  }
  if (
    error instanceof MaxTurnsExceededError ||
    error instanceof InvoiceEvidenceError ||
    error instanceof McpIntegrationError ||
    error instanceof AttachmentIngressError ||
    error instanceof RunQueueError
  ) {
    return { kind: "technical_error", code: "unavailable" };
  }

  return { kind: "technical_error", code: "unavailable" };
}

export class InvoiceRecognitionApplication {
  private readonly configuration: InvoiceAgentConfiguration;
  private readonly attachmentUploader: AttachmentUploader;
  private readonly clarificationStore: ClarificationStore;
  private readonly runtime: InvoiceAgentRuntime;
  private readonly queue: BoundedRunQueue;
  private readonly draftWorkflow: RevolutDraftWorkflow;
  private readonly agent;
  private readonly activeChats = new Set<number>();
  private readonly activeChatControllers = new Map<number, AbortController>();
  private readonly chatsWithStartedDraft = new Set<number>();

  constructor(
    configuration: InvoiceAgentConfiguration,
    mcpConnections: InvoiceMcpConnections,
  ) {
    this.configuration = configuration;
    this.attachmentUploader = new AttachmentUploader(
      configuration,
      async (refresh) => await mcpConnections.getInvoiceAccessToken(refresh),
    );
    this.clarificationStore = new ClarificationStore(
      configuration.limits.clarificationTtlMs,
      async (attachmentId) => {
        await this.attachmentUploader.delete(attachmentId);
      },
    );
    this.draftWorkflow = new RevolutDraftWorkflow(
      this.clarificationStore,
      mcpConnections,
    );
    this.runtime = new InvoiceAgentRuntime(configuration);
    this.queue = new BoundedRunQueue(
      configuration.limits.maxConcurrentRuns,
      configuration.limits.maxQueueSize,
    );
    this.agent = createInvoiceRecognitionAgent(
      mcpConnections.servers,
      configuration.gbrainModelName,
    );
  }

  async handle(
    message: TelegramInboundMessage,
  ): Promise<InvoiceApplicationResult> {
    try {
      authorizeTelegramSender(
        message,
        this.configuration.allowedTelegramUserIds,
      );
    } catch (error) {
      return mapApplicationError(error);
    }

    if (
      message.content.kind === "text" &&
      message.content.text.trim() === "/cancel"
    ) {
      if (this.chatsWithStartedDraft.has(message.chatId)) {
        return { kind: "draft_in_progress" };
      }
      this.activeChatControllers.get(message.chatId)?.abort();
      await this.clarificationStore.clear(message.chatId);
      return { kind: "cancelled" };
    }

    if (this.activeChats.has(message.chatId)) {
      return { kind: "busy" };
    }

    this.activeChats.add(message.chatId);
    const chatController = new AbortController();
    this.activeChatControllers.set(message.chatId, chatController);

    try {
      return await this.queue.enqueue(async (shutdownSignal) => {
        const signal = AbortSignal.any([
          chatController.signal,
          shutdownSignal,
        ]);

        try {
          return await this.process(message, signal);
        } catch (error) {
          return mapApplicationError(error);
        }
      });
    } catch (error) {
      return mapApplicationError(error);
    } finally {
      this.chatsWithStartedDraft.delete(message.chatId);
      this.activeChatControllers.delete(message.chatId);
      this.activeChats.delete(message.chatId);
    }
  }

  async shutdown(): Promise<void> {
    for (const controller of this.activeChatControllers.values()) {
      controller.abort();
    }
    await this.queue.shutdown();
    await this.clarificationStore.clearAll();
    await this.runtime.close();
  }

  private async process(
    message: TelegramInboundMessage,
    signal: AbortSignal,
  ): Promise<InvoiceApplicationResult> {
    const prepared = await this.prepareAction(message, signal);
    if (prepared.kind === "invalid_transfer_reason") {
      return {
        kind: "transfer_reason_required",
        options: prepared.options,
        invalidSelection: true,
      };
    }
    if (prepared.kind === "draft") {
      return await this.createDraft({
        chatId: message.chatId,
        inputRevisionId: prepared.inputRevisionId,
        invoice: prepared.invoice,
        source: prepared.source,
        transferReasonCode: prepared.transferReasonCode,
        signal,
      });
    }

    let attachmentTransferredToClarification = false;

    try {
      const run = await this.runtime.run(
        this.agent,
        serializeAgentInput(prepared.input),
        prepared.input.inputRevisionId,
        signal,
      );
      signal.throwIfAborted();
      const result = await this.handleRunResult(
        message.chatId,
        run,
        prepared.source,
        signal,
      );
      attachmentTransferredToClarification =
        prepared.attachmentOwnership === "run" &&
        holdsConversationState(result);
      return result;
    } finally {
      if (prepared.localMedia) {
        await removeLocalInvoiceMedia(prepared.localMedia.directory).catch(
          () => undefined,
        );
      }
      const attachment = remoteAttachment(prepared.source);
      if (
        attachment &&
        prepared.attachmentOwnership === "run" &&
        !attachmentTransferredToClarification
      ) {
        await this.attachmentUploader
          .delete(attachment.attachmentId)
          .catch(() => undefined);
      }
    }
  }

  private async prepareAction(
    message: TelegramInboundMessage,
    signal: AbortSignal,
  ): Promise<PreparedAction> {
    if (message.content.kind === "text") {
      const isClarification = await this.clarificationStore.has(message.chatId);
      const text = boundedInvoiceText(
        message.content.text,
        isClarification
          ? Math.min(this.configuration.limits.maxTextCharacters, 5_000)
          : this.configuration.limits.maxTextCharacters,
      );
      const clarification = await this.clarificationStore.get(
        message.chatId,
        text,
      );
      if (clarification?.kind === "draft") {
        return clarification;
      }
      if (clarification?.kind === "invalid_transfer_reason") {
        return clarification;
      }
      const inputRevisionId =
        clarification?.inputRevisionId ?? createInputRevisionId();
      const source = clarification?.source ?? textInvoiceSource(text);
      return {
        kind: "analysis",
        source,
        input: createAnalyzeInvoiceInput({
          inputRevisionId,
          source,
          ...(clarification
            ? { clarificationContext: clarification.context }
            : {}),
        }),
        ...(source.type === "attachment"
          ? { attachmentOwnership: "clarification" as const }
          : {}),
      };
    }

    const inputRevisionId = createInputRevisionId();
    const localMedia = await downloadTelegramInvoiceMedia({
      message,
      botToken: this.configuration.telegramBotToken,
      maxBytes: this.configuration.limits.maxMediaBytes,
      signal,
    });

    let attachment: RemoteInvoiceAttachment | undefined;
    try {
      attachment = await this.attachmentUploader.upload({
        localMedia,
        inputRevisionId,
        signal,
      });
      const supplementalText = message.content.caption?.trim()
        ? boundedInvoiceText(
            message.content.caption,
            this.configuration.limits.maxTextCharacters,
          )
        : undefined;
      const source = attachmentInvoiceSource(attachment, supplementalText);
      const input = createAnalyzeInvoiceInput({ inputRevisionId, source });
      await this.clarificationStore.clear(message.chatId);
      return {
        kind: "analysis",
        localMedia,
        source,
        input,
        attachmentOwnership: "run",
      };
    } catch (error) {
      if (attachment) {
        await this.attachmentUploader
          .delete(attachment.attachmentId)
          .catch(() => undefined);
      }
      await removeLocalInvoiceMedia(localMedia.directory).catch(() => undefined);
      throw error;
    }
  }

  private async handleRunResult(
    chatId: number,
    run: ValidatedInvoiceRun,
    source: InvoiceSource,
    signal?: AbortSignal,
  ): Promise<InvoiceApplicationResult> {
    signal?.throwIfAborted();
    const analysis = run.result;
    if (analysis.status === "needs_clarification") {
      const questionsByField = new Map(
        analysis.questions.map((question) => [question.field, question]),
      );
      const questions = analysis.missingFields
        .map((field) => questionsByField.get(field))
        .filter((question) => question !== undefined);
      if (questions.length !== analysis.missingFields.length) {
        throw new McpIntegrationError("invalid_output");
      }
      await this.clarificationStore.set({
        chatId,
        result: analysis,
        source,
      });
      if (signal?.aborted) {
        await this.clarificationStore.clear(chatId);
        signal.throwIfAborted();
      }
      return {
        kind: "needs_clarification",
        questions: questions.map(
          (question) => `${question.field}: ${question.question}`,
        ),
      };
    }

    if (analysis.status === "not_invoice") {
      await this.clarificationStore.clear(chatId);
      return { kind: "not_invoice" };
    }

    return await this.createDraft({
      chatId,
      inputRevisionId: analysis.inputRevisionId,
      invoice: analysis.invoice,
      source,
      ...(signal ? { signal } : {}),
    });
  }

  private async createDraft(options: {
    chatId: number;
    inputRevisionId: string;
    invoice: InvoiceData;
    source: InvoiceSource;
    transferReasonCode?: string;
    signal?: AbortSignal;
  }): Promise<RevolutDraftWorkflowResult> {
    this.chatsWithStartedDraft.add(options.chatId);
    return await this.draftWorkflow.create(options);
  }

}

export function invoiceResultToTelegramReply(
  result: InvoiceApplicationResult,
): string {
  switch (result.kind) {
    case "draft_created":
      return result.idempotentReplay
        ? `Черновик платежа уже был создан в Revolut.\nDraft ID: ${result.draftId}`
        : `Черновик платежа успешно создан в Revolut.\nDraft ID: ${result.draftId}`;
    case "needs_clarification":
      return `Нужно уточнить данные:\n${result.questions.map((question) => `• ${question}`).join("\n")}`;
    case "banking_clarification":
      return `Для создания черновика нужны банковские данные:\n${result.questions.map((question) => `• ${question}`).join("\n")}`;
    case "transfer_reason_required":
      return [
        result.invalidSelection
          ? "Выберите точный код причины перевода из списка:"
          : "Revolut требует указать причину перевода. Ответьте точным кодом:",
        ...result.options.map(
          (option) => `• ${option.code} — ${option.description}`,
        ),
      ].join("\n");
    case "operator_required":
      return result.reason === "unknown_outcome"
        ? "Результат создания черновика неизвестен. Не повторяйте операцию: оператор должен проверить Revolut."
        : result.reason === "auth"
          ? "Не удалось авторизовать создание черновика. Обратитесь к оператору."
          : result.reason === "unsupported_data"
            ? "Revolut запросил данные, которые нельзя безопасно уточнить в этом диалоге. Обратитесь к оператору."
            : "Черновик не создан: требуется проверка оператором.";
    case "not_invoice":
      return "Не удалось определить инвойс в этом сообщении.";
    case "cancelled":
      return "Обработка инвойса отменена.";
    case "draft_in_progress":
      return "Создание черновика уже выполняется. Дождитесь результата.";
    case "access_denied":
      return "Доступ к Invoice Agent не разрешён.";
    case "busy":
      return "Invoice Agent занят. Попробуйте ещё раз немного позже.";
    case "input_error":
      return result.code === "type"
        ? "Поддерживаются PDF, JPEG, PNG и WEBP в пределах настроенного размера."
        : "Сообщение пустое или превышает допустимый размер.";
    case "technical_error":
      return result.code === "auth"
        ? "Сессия сервиса истекла. Обратитесь к оператору."
        : result.code === "timeout"
          ? "Обработка заняла слишком много времени. Попробуйте ещё раз."
          : "Не удалось обработать инвойс. Попробуйте ещё раз позже.";
  }
}

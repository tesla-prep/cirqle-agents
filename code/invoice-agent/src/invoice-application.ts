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
  type FieldAssessment,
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
import { BoundedRunQueue, RunQueueError } from "./run-queue.js";
import {
  downloadTelegramInvoiceMedia,
  removeLocalInvoiceMedia,
  TelegramMediaError,
  type LocalInvoiceMedia,
} from "./telegram-media.js";
import type { TelegramInboundMessage } from "./telegram-inbound-message.js";

interface AnalysisCompleted {
  kind: "analysis_completed";
  inputRevisionId: string;
  invoice: InvoiceData;
  evidence: {
    analyzerCallId: string;
    fields: FieldAssessment[];
  };
}

export type InvoiceApplicationResult =
  | AnalysisCompleted
  | { kind: "needs_clarification"; questions: string[] }
  | { kind: "not_invoice" }
  | { kind: "cancelled" }
  | { kind: "access_denied" }
  | { kind: "busy" }
  | { kind: "input_error"; code: "empty" | "size" | "type" }
  | { kind: "technical_error"; code: "auth" | "timeout" | "unavailable" };

interface PreparedRun {
  input: AnalyzeInvoiceInput;
  source: InvoiceSource;
  attachmentOwnership?: "run" | "clarification";
  localMedia?: LocalInvoiceMedia;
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
  private readonly agent;
  private readonly activeChats = new Set<number>();
  private readonly activeChatControllers = new Map<number, AbortController>();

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
    const prepared = await this.prepareRun(message, signal);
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
        result.kind === "needs_clarification";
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

  private async prepareRun(
    message: TelegramInboundMessage,
    signal: AbortSignal,
  ): Promise<PreparedRun> {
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
      const inputRevisionId =
        clarification?.inputRevisionId ?? createInputRevisionId();
      const source = clarification?.source ?? textInvoiceSource(text);
      return {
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
      const source = attachmentInvoiceSource(attachment);
      const input = createAnalyzeInvoiceInput({ inputRevisionId, source });
      await this.clarificationStore.clear(message.chatId);
      return {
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
    if (run.result.status === "needs_clarification") {
      const result = run.result;
      const question = result.questions.find((candidate) =>
        result.missingFields.includes(candidate.field),
      );
      if (!question) {
        throw new McpIntegrationError("invalid_output");
      }
      await this.clarificationStore.set({
        chatId,
        result,
        source,
      });
      if (signal?.aborted) {
        await this.clarificationStore.clear(chatId);
        signal.throwIfAborted();
      }
      return {
        kind: "needs_clarification",
        questions: [question.question],
      };
    }

    await this.clarificationStore.clear(chatId);
    signal?.throwIfAborted();
    if (run.result.status === "not_invoice") {
      return { kind: "not_invoice" };
    }

    return {
      kind: "analysis_completed",
      inputRevisionId: run.result.inputRevisionId,
      invoice: run.result.invoice,
      evidence: {
        analyzerCallId: run.analyzerCallId,
        fields: run.result.fieldAssessments,
      },
    };
  }
}

export function invoiceResultToTelegramReply(
  result: InvoiceApplicationResult,
): string {
  switch (result.kind) {
    case "analysis_completed":
      return [
        "Инвойс распознан и готов к созданию банковского драфта.",
        `Поставщик: ${result.invoice.supplierName ?? "не указан"}`,
        `Сумма: ${result.invoice.amount ?? "не указана"} ${result.invoice.currency ?? ""}`.trim(),
        `Назначение: ${result.invoice.paymentReference ?? "не указано"}`,
        ...(result.invoice.dueDate
          ? [`Срок оплаты: ${result.invoice.dueDate}`]
          : []),
      ].join("\n");
    case "needs_clarification":
      return `Нужно уточнить данные:\n${result.questions.map((question) => `• ${question}`).join("\n")}`;
    case "not_invoice":
      return "Не удалось определить инвойс в этом сообщении.";
    case "cancelled":
      return "Обработка инвойса отменена.";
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

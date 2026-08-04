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
  type CompleteInvoiceData,
  type InvoiceEvidence,
} from "./invoice-domain.js";
import {
  authorizeTelegramSender,
  createAttachmentAnalyzeInvoiceInput,
  createInputRevisionId,
  createTextAnalyzeInvoiceInput,
  InvoiceInputError,
  serializeAgentInput,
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
  invoice: CompleteInvoiceData;
  evidence: {
    analyzerCallId: string;
    fields: InvoiceEvidence[];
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
  attachment?: RemoteInvoiceAttachment;
  localMedia?: LocalInvoiceMedia;
}

function caption(message: TelegramInboundMessage): string | undefined {
  return message.content.kind === "text"
    ? undefined
    : message.content.caption;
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
    this.attachmentUploader = new AttachmentUploader(configuration);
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
          await this.clarificationStore.clear(message.chatId);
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
    let retainAttachment = false;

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
        prepared.attachment,
        signal,
      );
      retainAttachment = result.kind === "needs_clarification";
      return result;
    } finally {
      if (prepared.localMedia) {
        await removeLocalInvoiceMedia(prepared.localMedia.directory).catch(
          () => undefined,
        );
      }
      if (prepared.attachment && !retainAttachment) {
        await this.attachmentUploader
          .delete(prepared.attachment.attachmentId)
          .catch(() => undefined);
      }
    }
  }

  private async prepareRun(
    message: TelegramInboundMessage,
    signal: AbortSignal,
  ): Promise<PreparedRun> {
    if (message.content.kind === "text") {
      const clarification = await this.clarificationStore.get(
        message.chatId,
        message.content.text,
      );
      const inputRevisionId =
        clarification?.inputRevisionId ?? createInputRevisionId();
      return {
        input: createTextAnalyzeInvoiceInput({
          inputRevisionId,
          text: message.content.text,
          maxCharacters: this.configuration.limits.maxTextCharacters,
          ...(clarification ? { clarification: clarification.context } : {}),
        }),
        ...(clarification?.context.attachment
          ? {
              attachment: {
                attachmentId:
                  clarification.context.attachment.attachmentId,
                mediaType: clarification.context.attachment.mediaType,
                expiresAt: new Date(
                  clarification.context.attachment.expiresAt,
                ),
              },
            }
          : {}),
      };
    }

    const inputRevisionId = createInputRevisionId();
    const mediaCaption = caption(message);
    if (
      mediaCaption &&
      mediaCaption.trim().length >
        this.configuration.limits.maxTextCharacters
    ) {
      throw new InvoiceInputError("text_too_long");
    }
    await this.clarificationStore.clear(message.chatId);
    const localMedia = await downloadTelegramInvoiceMedia({
      message,
      botToken: this.configuration.telegramBotToken,
      maxBytes: this.configuration.limits.maxMediaBytes,
      signal,
    });

    try {
      const attachment = await this.attachmentUploader.upload({
        localMedia,
        inputRevisionId,
        signal,
      });
      return {
        localMedia,
        attachment,
        input: createAttachmentAnalyzeInvoiceInput({
          inputRevisionId,
          attachment,
          maxCharacters: this.configuration.limits.maxTextCharacters,
          ...(mediaCaption ? { caption: mediaCaption } : {}),
        }),
      };
    } catch (error) {
      await removeLocalInvoiceMedia(localMedia.directory).catch(() => undefined);
      throw error;
    }
  }

  private async handleRunResult(
    chatId: number,
    run: ValidatedInvoiceRun,
    attachment?: RemoteInvoiceAttachment,
    signal?: AbortSignal,
  ): Promise<InvoiceApplicationResult> {
    signal?.throwIfAborted();
    if (run.result.status === "needs_clarification") {
      await this.clarificationStore.set({
        chatId,
        result: run.result,
        ...(attachment ? { attachment } : {}),
      });
      if (signal?.aborted) {
        await this.clarificationStore.clear(chatId);
        signal.throwIfAborted();
      }
      return {
        kind: "needs_clarification",
        questions: run.result.questions,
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
        fields: run.result.evidence,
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
        `Поставщик: ${result.invoice.supplier}`,
        `Сумма: ${result.invoice.amount} ${result.invoice.currency}`,
        `Назначение: ${result.invoice.paymentReference}`,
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

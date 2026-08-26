import {
  Bot,
  GrammyError,
  HttpError,
  type BotError,
  type Context,
} from "grammy";

import {
  renderTelegramAgentRunFooter,
  renderTelegramRichHtml,
  splitTelegramRichHtml,
  TelegramThinkingDraft,
} from "@cirqle/telegram";

import { getSafeErrorName } from "./safe-error-name.js";
import {
  combineTelegramPhotoAlbum,
  normalizeTelegramInboundMessage,
  type TelegramInboundMessage,
} from "./telegram-inbound-message.js";

const FAILED_MESSAGE =
  "The message could not be accepted. Please send it again.";
const MEDIA_GROUP_DEDUP_TTL_MS = 60 * 60 * 1_000;
const MEDIA_GROUP_SETTLE_MS = 1_000;
const UNSUPPORTED_MESSAGE =
  "Supported inputs are text messages, documents, and photos.";

interface TelegramErrorLog {
  errorType:
    | "downstream_callback_rejected"
    | "telegram_api_error"
    | "telegram_network_error"
    | "telegram_update_failed"
    | "telegram_stop_failed";
  errorName: string;
  causeName?: string;
}

export interface TelegramIngressLogger {
  info(event: string, fields: Readonly<Record<string, string | number>>): void;
  error(event: string, fields: TelegramErrorLog): void;
}

export const consoleTelegramIngressLogger: TelegramIngressLogger = {
  info(event, fields) {
    console.info(event, fields);
  },
  error(event, fields) {
    console.error(event, fields);
  },
};

export interface InvoiceTelegramReply {
  message: string;
  workedMs?: number;
}

type OnTelegramInboundMessage = (
  message: TelegramInboundMessage,
  beforeDelivery: () => Promise<void>,
) => Promise<InvoiceTelegramReply | undefined>;

interface CreateInvoiceTelegramBotOptions {
  token: string;
  onInboundMessage: OnTelegramInboundMessage;
  modelName: string;
  logger?: TelegramIngressLogger;
}

class TelegramInboundProcessingError extends Error {
  constructor(message: TelegramInboundMessage, cause: unknown) {
    super("The downstream Telegram message callback rejected the input.", {
      cause,
    });
    this.name = "TelegramInboundProcessingError";
    void message;
  }
}

// Every agent-authored reply goes out as rich HTML, so an invoice value that
// happens to contain "&" or "<" is escaped by the shared renderer instead of
// failing the send and turning a created draft into an operator escalation.
async function replyWithRichText(
  context: Context,
  reply: InvoiceTelegramReply,
  modelName: string,
): Promise<void> {
  const rendered =
    renderTelegramRichHtml(reply.message) +
    (reply.workedMs === undefined
      ? ""
      : renderTelegramAgentRunFooter(modelName, reply.workedMs));
  for (const html of splitTelegramRichHtml(rendered)) {
    await context.replyWithRichMessage({ html });
  }
}

export function createInvoiceTelegramBot({
  token,
  onInboundMessage,
  modelName,
  logger = consoleTelegramIngressLogger,
}: CreateInvoiceTelegramBotOptions): Bot {
  const bot = new Bot(token);
  const processedMediaGroups = new Set<string>();
  const pendingMediaGroups = new Map<
    string,
    {
      messages: TelegramInboundMessage[];
      replyContext: Context;
      timer: NodeJS.Timeout;
    }
  >();

  const flushMediaGroup = async (mediaGroupKey: string): Promise<void> => {
    const pending = pendingMediaGroups.get(mediaGroupKey);
    if (!pending) {
      return;
    }
    pendingMediaGroups.delete(mediaGroupKey);
    processedMediaGroups.add(mediaGroupKey);
    setTimeout(() => {
      processedMediaGroups.delete(mediaGroupKey);
    }, MEDIA_GROUP_DEDUP_TTL_MS).unref();

    const album = combineTelegramPhotoAlbum(pending.messages);
    if (!album) {
      try {
        await pending.replyContext.reply(UNSUPPORTED_MESSAGE);
      } catch (error) {
        logTelegramBotError(logger, error);
      }
      return;
    }

    let reply: InvoiceTelegramReply | undefined;
    try {
      reply = await onInboundMessage(album, async () => undefined);
    } catch (error) {
      try {
        await pending.replyContext.reply(FAILED_MESSAGE);
      } catch (replyError) {
        logTelegramBotError(logger, replyError);
      }
      logTelegramBotError(
        logger,
        new TelegramInboundProcessingError(album, error),
      );
      return;
    }

    if (!reply) {
      return;
    }

    try {
      await replyWithRichText(pending.replyContext, reply, modelName);
    } catch (error) {
      logTelegramBotError(logger, error);
    }
  };

  bot.on(
    ["message:text", "message:document", "message:photo"],
    async (context) => {
      const inboundMessage = normalizeTelegramInboundMessage(context.update);

      if (!inboundMessage) {
        await context.reply(UNSUPPORTED_MESSAGE);
        return;
      }

      const mediaGroupKey = inboundMessage.mediaGroupId
        ? `${inboundMessage.chatId}:${inboundMessage.mediaGroupId}`
        : undefined;

      if (mediaGroupKey && processedMediaGroups.has(mediaGroupKey)) {
        return;
      }

      if (mediaGroupKey && inboundMessage.content.kind === "photo") {
        const pending = pendingMediaGroups.get(mediaGroupKey);
        if (pending) {
          clearTimeout(pending.timer);
          pending.messages.push(inboundMessage);
          pending.timer = setTimeout(() => {
            void flushMediaGroup(mediaGroupKey);
          }, MEDIA_GROUP_SETTLE_MS);
          pending.timer.unref();
        } else {
          const timer = setTimeout(() => {
            void flushMediaGroup(mediaGroupKey);
          }, MEDIA_GROUP_SETTLE_MS);
          timer.unref();
          pendingMediaGroups.set(mediaGroupKey, {
            messages: [inboundMessage],
            replyContext: context,
            timer,
          });
        }
        return;
      }

      const thinkingDraft = new TelegramThinkingDraft(
        modelName,
        async (richMessage) =>
          await context.replyWithRichMessageDraft(richMessage, {
            draft_id: inboundMessage.messageId,
          }),
      );

      let reply: InvoiceTelegramReply | undefined;
      try {
        await thinkingDraft.start();
        reply = await onInboundMessage(
          inboundMessage,
          async () => await thinkingDraft.stop(),
        );
      } catch (error) {
        await thinkingDraft.stop();
        await context.reply(FAILED_MESSAGE);
        throw new TelegramInboundProcessingError(inboundMessage, error);
      }
      await thinkingDraft.stop();

      if (reply) {
        await replyWithRichText(context, reply, modelName);
      }
    },
  );

  bot.on("message", async (context) => {
    await context.reply(UNSUPPORTED_MESSAGE);
  });

  return bot;
}

function logTelegramBotError(
  logger: TelegramIngressLogger,
  error: unknown,
): void {
  if (error instanceof TelegramInboundProcessingError) {
    logger.error("telegram_message_processing_failed", {
      errorType: "downstream_callback_rejected",
      errorName: getSafeErrorName(error),
      causeName: getSafeErrorName(error.cause),
    });
    return;
  }

  logger.error("telegram_bot_update_failed", {
    errorType:
      error instanceof GrammyError
        ? "telegram_api_error"
        : error instanceof HttpError
          ? "telegram_network_error"
          : "telegram_update_failed",
    errorName: getSafeErrorName(error),
  });
}

export function registerTelegramBotErrorBoundary(
  bot: Bot,
  logger: TelegramIngressLogger,
): void {
  bot.catch((botError: BotError<Context>) => {
    logTelegramBotError(logger, botError.error);
  });
}

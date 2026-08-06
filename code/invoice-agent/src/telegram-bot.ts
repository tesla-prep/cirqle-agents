import {
  Bot,
  GrammyError,
  HttpError,
  type BotError,
  type Context,
} from "grammy";

import { getSafeErrorName } from "./safe-error-name.js";
import {
  normalizeTelegramInboundMessage,
  type TelegramInboundMessage,
} from "./telegram-inbound-message.js";

const FAILED_MESSAGE =
  "Не удалось принять сообщение. Попробуйте отправить его ещё раз.";
const MEDIA_GROUP_DEDUP_TTL_MS = 60 * 60 * 1_000;
const UNSUPPORTED_MESSAGE =
  "Поддерживаются текстовые сообщения, документы и фотографии.";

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

type OnTelegramInboundMessage = (
  message: TelegramInboundMessage,
) => Promise<string | undefined>;

interface CreateInvoiceTelegramBotOptions {
  token: string;
  onInboundMessage: OnTelegramInboundMessage;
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

export function createInvoiceTelegramBot({
  token,
  onInboundMessage,
}: CreateInvoiceTelegramBotOptions): Bot {
  const bot = new Bot(token);
  const processedMediaGroups = new Set<string>();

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

      if (mediaGroupKey) {
        processedMediaGroups.add(mediaGroupKey);
        setTimeout(() => {
          processedMediaGroups.delete(mediaGroupKey);
        }, MEDIA_GROUP_DEDUP_TTL_MS).unref();
      }

      let reply: string | undefined;
      try {
        reply = await onInboundMessage(inboundMessage);
      } catch (error) {
        await context.reply(FAILED_MESSAGE);
        throw new TelegramInboundProcessingError(inboundMessage, error);
      }

      if (reply) {
        await context.reply(reply);
      }
    },
  );

  bot.on("message", async (context) => {
    await context.reply(UNSUPPORTED_MESSAGE);
  });

  return bot;
}

export function registerTelegramBotErrorBoundary(
  bot: Bot,
  logger: TelegramIngressLogger,
): void {
  bot.catch((botError: BotError<Context>) => {
    const error = botError.error;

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
  });
}

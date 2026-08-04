import { Bot, type BotError, type Context } from "grammy";

import {
  normalizeTelegramInboundMessage,
  type TelegramInboundMessage,
} from "./telegram-inbound-message.js";

const ACCEPTED_MESSAGE = "Сообщение принято.";
const FAILED_MESSAGE =
  "Не удалось принять сообщение. Попробуйте отправить его ещё раз.";
const UNSUPPORTED_MESSAGE =
  "Поддерживаются текстовые сообщения, документы и фотографии.";

interface TelegramErrorLog {
  errorType:
    | "downstream_callback_rejected"
    | "telegram_update_failed"
    | "telegram_stop_failed";
  updateId?: number;
  chatId?: number;
  messageId?: number;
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
) => Promise<void>;

interface CreateInvoiceTelegramBotOptions {
  token: string;
  onInboundMessage: OnTelegramInboundMessage;
}

class TelegramInboundProcessingError extends Error {
  readonly trace: Required<
    Pick<TelegramErrorLog, "updateId" | "chatId" | "messageId">
  >;

  constructor(message: TelegramInboundMessage) {
    super("The downstream Telegram message callback rejected the input.");
    this.name = "TelegramInboundProcessingError";
    this.trace = {
      updateId: message.updateId,
      chatId: message.chatId,
      messageId: message.messageId,
    };
  }
}

export function createInvoiceTelegramBot({
  token,
  onInboundMessage,
}: CreateInvoiceTelegramBotOptions): Bot {
  const bot = new Bot(token);

  bot.on(
    ["message:text", "message:document", "message:photo"],
    async (context) => {
      const inboundMessage = normalizeTelegramInboundMessage(context.update);

      if (!inboundMessage) {
        await context.reply(UNSUPPORTED_MESSAGE);
        return;
      }

      try {
        await onInboundMessage(inboundMessage);
      } catch {
        await context.reply(FAILED_MESSAGE);
        throw new TelegramInboundProcessingError(inboundMessage);
      }

      await context.reply(ACCEPTED_MESSAGE);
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
        ...error.trace,
      });
      return;
    }

    const message = botError.ctx.message;

    logger.error("telegram_bot_update_failed", {
      errorType: "telegram_update_failed",
      updateId: botError.ctx.update.update_id,
      ...(message ? { chatId: message.chat.id, messageId: message.message_id } : {}),
    });
  });
}

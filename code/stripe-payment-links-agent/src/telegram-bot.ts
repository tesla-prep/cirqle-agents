import {
  Bot,
  GrammyError,
  HttpError,
  type BotError,
  type Context,
} from "grammy";

import type {
  StripePaymentLinksApplication,
  StripePaymentLinksApplicationResult,
} from "./application.js";
import { TelegramThinkingMessage } from "./telegram-thinking-message.js";

const ACCESS_DENIED = "This bot is restricted to authorised team members.";
const BUSY = "This chat already has a request in progress. Please wait.";
const INVALID_TEXT = "Send a non-empty text request of the allowed size.";
const TECHNICAL_ERROR =
  "The payment link could not be created because of a technical error. No link is being returned.";
const UNSUPPORTED = "Only text messages are supported.";

function renderApplicationResult(
  result: StripePaymentLinksApplicationResult,
): string | undefined {
  if (result.status === "unauthorized") return ACCESS_DENIED;
  if (result.status === "busy") return BUSY;
  if (result.status === "invalid_text") return INVALID_TEXT;
  return undefined;
}

export function createStripePaymentLinksTelegramBot(
  token: string,
  application: StripePaymentLinksApplication,
  modelName: string,
): Bot {
  const bot = new Bot(token);
  bot.on("message:text", async context => {
    const message = context.message;
    const thinkingMessage = new TelegramThinkingMessage(modelName, {
      send: async richMessage =>
        (await context.replyWithRichMessage(richMessage)).message_id,
      edit: async (messageId, richMessage) => {
        await context.api.editMessageText(
          message.chat.id,
          messageId,
          richMessage,
        );
      },
      delete: async messageId => {
        await context.api.deleteMessage(message.chat.id, messageId);
      },
    });
    try {
      await thinkingMessage.start();
      const result = await application.handleTelegramText({
        chatId: message.chat.id,
        messageId: message.message_id,
        ...(message.from ? { senderUserId: message.from.id } : {}),
        text: message.text,
      });
      await thinkingMessage.stop();
      const immediateReply = renderApplicationResult(result);
      if (immediateReply) await context.reply(immediateReply);
    } catch (error) {
      await thinkingMessage.stop();
      console.error("stripe_payment_links_message_failed", {
        errorName: error instanceof Error ? error.name : "UnknownError",
      });
      await context.reply(TECHNICAL_ERROR);
    }
  });
  bot.on("message", async context => {
    await context.reply(UNSUPPORTED);
  });
  return bot;
}

export function registerStripePaymentLinksTelegramErrorBoundary(
  bot: Bot,
): void {
  bot.catch((botError: BotError<Context>) => {
    const error = botError.error;
    console.error("stripe_payment_links_telegram_update_failed", {
      errorType:
        error instanceof GrammyError
          ? "telegram_api_error"
          : error instanceof HttpError
            ? "telegram_network_error"
            : "telegram_update_error",
      errorName: error instanceof Error ? error.name : "UnknownError",
    });
  });
}

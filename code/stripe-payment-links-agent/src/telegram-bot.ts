import {
  Bot,
  GrammyError,
  HttpError,
  type BotError,
  type Context,
} from "grammy";

import { TelegramThinkingDraft } from "@cirqle/telegram";

import type {
  StripePaymentLinksApplication,
  StripePaymentLinksApplicationResult,
  TelegramPaymentLinkRequest,
} from "./application.js";

const ACCESS_DENIED = "This bot is restricted to authorised team members.";
const BUSY = "This chat already has a request in progress. Please wait.";
const INVALID_TEXT = "Send a non-empty text request of the allowed size.";
const TECHNICAL_ERROR =
  "The request could not be processed because of a technical error. Please try again.";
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
    const input: TelegramPaymentLinkRequest = {
      chatId: message.chat.id,
      messageId: message.message_id,
      ...(message.from ? { senderUserId: message.from.id } : {}),
      text: message.text,
    };
    if (!application.isTelegramMessageAuthorized(input)) {
      await context.reply(ACCESS_DENIED);
      return;
    }
    const thinkingDraft = new TelegramThinkingDraft(
      modelName,
      async richMessage =>
        await context.replyWithRichMessageDraft(richMessage, {
          draft_id: message.message_id,
        }),
    );
    try {
      await thinkingDraft.start();
      const result = await application.handleTelegramText(
        input,
        async () => await thinkingDraft.stop(),
        progress => thinkingDraft.update(progress),
      );
      await thinkingDraft.stop();
      const immediateReply = renderApplicationResult(result);
      if (immediateReply) await context.reply(immediateReply);
    } catch (error) {
      await thinkingDraft.stop();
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

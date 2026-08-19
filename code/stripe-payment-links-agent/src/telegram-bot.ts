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

import type {
  StripePaymentLinksApplication,
  StripePaymentLinksApplicationResult,
} from "./application.js";
import { renderPaymentLinkTurnResult } from "./reply-renderer.js";

const ACCESS_DENIED = "This bot is restricted to authorised team members.";
const BUSY = "This chat already has a request in progress. Please wait.";
const INVALID_TEXT = "Send a non-empty text request of the allowed size.";
const TECHNICAL_ERROR =
  "The payment link could not be created because of a technical error. No link is being returned.";
const UNSUPPORTED = "Only text messages are supported.";

function renderApplicationResult(
  result: StripePaymentLinksApplicationResult,
): string {
  if (result.status === "unauthorized") return ACCESS_DENIED;
  if (result.status === "busy") return BUSY;
  if (result.status === "invalid_text") return INVALID_TEXT;
  return renderPaymentLinkTurnResult(result);
}

async function replyWithRichText(
  context: Context,
  message: string,
  modelName: string,
  workedMs?: number,
): Promise<void> {
  const rendered =
    renderTelegramRichHtml(message) +
    (workedMs === undefined
      ? ""
      : renderTelegramAgentRunFooter(modelName, workedMs));
  for (const html of splitTelegramRichHtml(rendered)) {
    await context.replyWithRichMessage({ html });
  }
}

export function createStripePaymentLinksTelegramBot(
  token: string,
  application: StripePaymentLinksApplication,
  modelName: string,
): Bot {
  const bot = new Bot(token);
  bot.on("message:text", async context => {
    const message = context.message;
    const thinkingDraft = new TelegramThinkingDraft(
      modelName,
      async richMessage =>
        await context.replyWithRichMessageDraft(richMessage, {
          draft_id: message.message_id,
        }),
    );
    const startedAt = Date.now();
    try {
      await thinkingDraft.start();
      const result = await application.handleTelegramText({
        chatId: message.chat.id,
        messageId: message.message_id,
        ...(message.from ? { senderUserId: message.from.id } : {}),
        text: message.text,
      });
      await thinkingDraft.stop();
      await replyWithRichText(
        context,
        renderApplicationResult(result),
        modelName,
        Date.now() - startedAt,
      );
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

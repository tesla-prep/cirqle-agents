import {
  Bot,
  GrammyError,
  HttpError,
  type BotError,
  type Context,
} from "grammy";
import type { InlineQueryResult } from "grammy/types";

import type { CrmApplication, TelegramResult } from "./application.js";
import type { CrmResult } from "./contracts.js";
import { CrmRunEvidenceError } from "./runtime.js";
import {
  renderTelegramAgentRunFooter,
  renderTelegramRichHtml,
  splitTelegramRichHtml,
  TelegramThinkingDraft,
} from "@cirqle/telegram";
import {
  normalizeTelegramGuestText,
  normalizeTelegramText,
} from "./telegram-text.js";
import {
  TELEGRAM_REVIEW_CALLBACK_DATA,
  telegramReviewActionForCallback,
  telegramReviewActionForCommand,
} from "./review.js";

const TECHNICAL_ERROR =
  "The request could not be processed. Please send it again.";
const START_MESSAGE =
  "I am the CRM Update Agent. I can talk a request through, help you refine it, and create or update a record or task in HubSpot. Describe what you need.";

function isMessageAddressedToBot(context: Context): boolean {
  const message = context.message;
  if (!message || message.chat.type === "private") return true;
  if (message.reply_to_message?.from?.id === context.me.id) return true;
  if (
    message.text &&
    telegramReviewActionForCommand(message.text, context.me.username)
  ) {
    return true;
  }

  const username = context.me.username;
  const text = message.text ?? message.caption;
  const entities = message.text === undefined
    ? message.caption_entities
    : message.entities;
  if (!username || !text || !entities) return false;

  const mention = `@${username}`.toLowerCase();
  return entities.some(entity =>
    entity.type === "mention"
    && text.slice(entity.offset, entity.offset + entity.length).toLowerCase()
      === mention
  );
}

function taskSuffix(result: Extract<CrmResult, { status: "created" | "updated" }>): string {
  if (!result.task) return "";
  return result.task.status === "created"
    ? ` Task created: ${result.task.taskId}.`
    : ` Task updated: ${result.task.taskId}.`;
}

interface RenderedTelegramResult {
  message: string;
  workedMs?: number;
}

function renderResult(result: TelegramResult): RenderedTelegramResult {
  if (result.kind === "unauthorized") {
    return { message: "You do not have access to the CRM Update Agent." };
  }
  if (result.kind === "invalid_text") {
    return {
      message: "Send a non-empty text request shorter than the configured limit.",
    };
  }
  if (result.kind === "busy") {
    return { message: "The agent is busy. Try again in a few seconds." };
  }
  if (result.kind === "conversation") {
    return { message: result.message, workedMs: result.workedMs };
  }
  if (result.kind === "review") {
    return { message: result.message };
  }
  if (result.kind === "direct") {
    if (result.result.status === "clarification") {
      return { message: result.result.message };
    }
    if (result.result.status === "applied") {
      return {
        message: `CRM request applied. Record: ${result.result.recordId ?? "created"}.`,
      };
    }
    if (result.result.status === "stale") {
      return {
        message: "CRM data changed while the request was being resolved. Nothing was overwritten; please review the current value.",
      };
    }
    if (result.result.status === "unknown") {
      return {
        message: "HubSpot returned an unknown outcome. The request will not be retried automatically; please verify it before trying again.",
      };
    }
    return { message: "The CRM request failed and was not applied." };
  }
  if (result.result.status === "review_required") {
    return {
      message: `A human needs to review this. Reason: ${result.result.reason}. CRM data was not changed.`,
    };
  }
  const action = result.result.status === "created" ? "created" : "updated";
  return {
    message: `CRM record ${action}: ${result.result.recordId}.${taskSuffix(result.result)}`,
  };
}

function guestReply(
  updateId: number,
  renderedResult: RenderedTelegramResult,
  modelName: string,
): InlineQueryResult {
  const footer =
    renderedResult.workedMs === undefined
      ? ""
      : renderTelegramAgentRunFooter(modelName, renderedResult.workedMs);
  const [html = TECHNICAL_ERROR] = splitTelegramRichHtml(
    renderTelegramRichHtml(renderedResult.message) + footer,
  );
  return {
    type: "article",
    id: `crm-${updateId}`,
    title: "CRM Update Agent",
    input_message_content: {
      message_text: html,
      parse_mode: "HTML",
    },
  };
}

async function removeReviewKeyboards(
  context: Context,
  chatId: number,
  messageIds: readonly number[],
): Promise<void> {
  for (const messageId of new Set(messageIds)) {
    try {
      await context.api.editMessageReplyMarkup(chatId, messageId);
    } catch (error) {
      console.error("crm_telegram_review_keyboard_remove_failed", {
        messageId,
        errorName: error instanceof Error ? error.name : "UnknownError",
      });
    }
  }
}

export function createCrmTelegramBot(
  token: string,
  application: CrmApplication,
  modelName: string,
): Bot {
  const bot = new Bot(token);
  bot.command("start", async context => {
    if (!isMessageAddressedToBot(context)) return;
    await context.reply(
      application.isTelegramMessageAuthorized({
        chatId: context.chat.id,
        chatType: context.chat.type,
        ...(context.from ? { senderUserId: context.from.id } : {}),
      })
        ? START_MESSAGE
        : "You do not have access to the CRM Update Agent.",
    );
  });
  bot.callbackQuery(
    [
      TELEGRAM_REVIEW_CALLBACK_DATA.approve,
      TELEGRAM_REVIEW_CALLBACK_DATA.reject,
    ],
    async context => {
      const action = telegramReviewActionForCallback(
        context.callbackQuery.data,
      );
      const message = context.callbackQuery.message;
      if (!action || !message) {
        await context.answerCallbackQuery({
          text: "This proposal is no longer available.",
          show_alert: true,
        });
        return;
      }
      await context.answerCallbackQuery({ text: "Processing…" });
      try {
        const result = await application.handleTelegramText({
          chatId: message.chat.id,
          chatType: message.chat.type,
          messageId: context.update.update_id,
          senderUserId: context.from.id,
          text:
            action === "approve"
              ? "Approve this proposal."
              : "Reject this proposal.",
          replyToMessageId: message.message_id,
          reviewAction: action,
        });
        if (result.kind === "review") {
          await removeReviewKeyboards(context, message.chat.id, [
            message.message_id,
            ...result.finalizedTelegramMessageIds,
          ]);
        }
        const renderedResult = renderResult(result);
        for (const reply of splitTelegramRichHtml(
          renderTelegramRichHtml(renderedResult.message),
        )) {
          await context.replyWithRichMessage({ html: reply });
        }
      } catch (error) {
        console.error("crm_telegram_review_callback_failed", {
          errorName: error instanceof Error ? error.name : "UnknownError",
        });
        await context.reply(TECHNICAL_ERROR);
      }
    },
  );
  bot.on("guest_message:text", async context => {
    const message = normalizeTelegramGuestText(context.update);
    if (!message) {
      await context.answerGuestQuery(
        guestReply(
          context.update.update_id,
          { message: "Only text messages are supported." },
          modelName,
        ),
      );
      return;
    }
    try {
      const result = await application.handleTelegramText(message);
      if (result.kind === "review") {
        await removeReviewKeyboards(
          context,
          message.chatId,
          result.finalizedTelegramMessageIds,
        );
      }
      await context.answerGuestQuery(
        guestReply(context.update.update_id, renderResult(result), modelName),
      );
    } catch (error) {
      console.error("crm_telegram_guest_message_failed", {
        errorName: error instanceof Error ? error.name : "UnknownError",
        errorCode:
          error instanceof CrmRunEvidenceError ? error.code : undefined,
      });
      await context
        .answerGuestQuery(
          guestReply(
            context.update.update_id,
            { message: TECHNICAL_ERROR },
            modelName,
          ),
        )
        .catch(() => undefined);
    }
  });
  bot.on("guest_message", async context => {
    await context.answerGuestQuery(
      guestReply(
        context.update.update_id,
        { message: "Only text messages are supported." },
        modelName,
      ),
    );
  });
  bot.on("message:text", async context => {
    if (!isMessageAddressedToBot(context)) return;
    const message = normalizeTelegramText(context.update);
    if (!message) {
      await context.reply("Only text messages are supported.");
      return;
    }
    if (!application.isTelegramMessageAuthorized(message)) {
      await context.reply(
        message.chatType === "private"
          ? "You do not have access to the CRM Update Agent."
          : "Use the configured CRM review chat for this request.",
      );
      return;
    }
    const thinkingDraft = new TelegramThinkingDraft(
      modelName,
      async richMessage =>
        await context.replyWithRichMessageDraft(richMessage, {
          draft_id: message.messageId,
        }),
    );
    try {
      await thinkingDraft.start();
      const reviewAction = application.isTelegramReviewChat(message.chatId)
        ? telegramReviewActionForCommand(message.text, context.me.username)
        : undefined;
      const result = await application.handleTelegramText(
        {
          ...message,
          ...(reviewAction === undefined ? {} : { reviewAction }),
        },
        progress => thinkingDraft.update(progress),
      );
      if (result.kind === "review") {
        await removeReviewKeyboards(
          context,
          message.chatId,
          result.finalizedTelegramMessageIds,
        );
      }
      const renderedResult = renderResult(result);
      const footer =
        renderedResult.workedMs === undefined
          ? ""
          : renderTelegramAgentRunFooter(modelName, renderedResult.workedMs);
      const replies = splitTelegramRichHtml(
        renderTelegramRichHtml(renderedResult.message) + footer,
      );
      await thinkingDraft.stop();
      for (const reply of replies) {
        await context.replyWithRichMessage({ html: reply });
      }
    } catch (error) {
      await thinkingDraft.stop();
      console.error("crm_telegram_message_failed", {
        errorName: error instanceof Error ? error.name : "UnknownError",
        errorCode:
          error instanceof CrmRunEvidenceError ? error.code : undefined,
      });
      await context.reply(TECHNICAL_ERROR);
    }
  });
  bot.on("message", async context => {
    if (!isMessageAddressedToBot(context)) return;
    await context.reply("Only text messages are supported.");
  });
  return bot;
}

export function registerTelegramErrorBoundary(bot: Bot): void {
  bot.catch((botError: BotError<Context>) => {
    const error = botError.error;
    console.error("crm_telegram_update_failed", {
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

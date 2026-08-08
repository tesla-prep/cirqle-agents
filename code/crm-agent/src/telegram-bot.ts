import {
  Bot,
  GrammyError,
  HttpError,
  type BotError,
  type Context,
} from "grammy";

import type { CrmApplication, TelegramResult } from "./application.js";
import type { CrmResult } from "./contracts.js";
import { CrmRunEvidenceError } from "./runtime.js";
import {
  renderTelegramAgentRunFooter,
  renderTelegramRichHtml,
} from "./telegram-html.js";
import { splitTelegramRichHtml } from "./telegram-html-splitter.js";
import { normalizeTelegramText } from "./telegram-text.js";
import { TelegramThinkingDraft } from "./telegram-thinking.js";

const TECHNICAL_ERROR =
  "The request could not be processed. Please send it again.";
const START_MESSAGE =
  "I am the CRM Update Agent. I can talk a request through, help you refine it, and create or update a record or task in HubSpot. Describe what you need.";
const SECONDS_PER_MINUTE = 60;

function formatWorkedTime(workedMs: number): string {
  const totalSeconds = Math.max(0, Math.round(workedMs / 1_000));
  if (totalSeconds < SECONDS_PER_MINUTE) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / SECONDS_PER_MINUTE);
  const seconds = totalSeconds % SECONDS_PER_MINUTE;
  return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
}

function taskSuffix(result: Extract<CrmResult, { status: "created" | "updated" }>): string {
  if (!result.task) return "";
  return result.task.status === "created"
    ? ` Task created: ${result.task.taskId}.`
    : ` Task updated: ${result.task.taskId}.`;
}

interface RenderedTelegramResult {
  message: string;
  workedTime?: string;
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
    return {
      message: result.message,
      workedTime: formatWorkedTime(result.workedMs),
    };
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

export function createCrmTelegramBot(
  token: string,
  application: CrmApplication,
  modelName: string,
): Bot {
  const bot = new Bot(token);
  const displayedModelName =
    modelName.charAt(0).toUpperCase() + modelName.slice(1);
  bot.command("start", async context => {
    await context.reply(
      application.isTelegramUserAuthorized(context.from?.id)
        ? START_MESSAGE
        : "You do not have access to the CRM Update Agent.",
    );
  });
  bot.on("message:text", async context => {
    const message = normalizeTelegramText(context.update);
    if (!message) {
      await context.reply("Only text messages are supported.");
      return;
    }
    if (!application.isTelegramUserAuthorized(message.senderUserId)) {
      await context.reply("You do not have access to the CRM Update Agent.");
      return;
    }
    const thinkingDraft = new TelegramThinkingDraft(
      displayedModelName,
      async richMessage =>
        await context.replyWithRichMessageDraft(richMessage, {
          draft_id: message.messageId,
        }),
    );
    try {
      await thinkingDraft.start();
      const renderedResult = renderResult(
        await application.handleTelegramText(
          message,
          progress => thinkingDraft.update(progress),
        ),
      );
      const footer = renderedResult.workedTime
        ? renderTelegramAgentRunFooter(
            displayedModelName,
            renderedResult.workedTime,
          )
        : "";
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

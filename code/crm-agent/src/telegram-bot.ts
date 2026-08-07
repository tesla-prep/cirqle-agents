import {
  Bot,
  GrammyError,
  HttpError,
  type BotError,
  type Context,
} from "grammy";

import type { CrmApplication, TelegramResult } from "./application.js";
import type { CrmResult } from "./contracts.js";
import { normalizeTelegramText } from "./telegram-text.js";

const TECHNICAL_ERROR =
  "Не удалось обработать запрос. Попробуйте отправить его ещё раз.";
const START_MESSAGE =
  "Я CRM Update Agent. Могу обсудить запрос, помочь его уточнить и создать или обновить запись либо задачу в HubSpot. Опишите, что нужно сделать.";

function taskSuffix(result: Extract<CrmResult, { status: "created" | "updated" }>): string {
  if (!result.task) return "";
  return result.task.status === "created"
    ? ` Задача создана: ${result.task.taskId}.`
    : ` Задача обновлена: ${result.task.taskId}.`;
}

function renderResult(result: TelegramResult): string {
  if (result.kind === "unauthorized") return "У вас нет доступа к CRM Update Agent.";
  if (result.kind === "invalid_text") return "Отправьте непустой текстовый запрос короче установленного лимита.";
  if (result.kind === "busy") return "Агент занят. Повторите запрос через несколько секунд.";
  if (result.kind === "clarification") return result.question;
  if (result.kind === "conversation") return result.message;
  if (result.result.status === "review_required") {
    return `Нужна проверка человеком. Причина: ${result.result.reason}. Данные CRM не изменены.`;
  }
  const action = result.result.status === "created" ? "создана" : "обновлена";
  return `Запись CRM ${action}: ${result.result.recordId}.${taskSuffix(result.result)}`;
}

export function createCrmTelegramBot(
  token: string,
  application: CrmApplication,
): Bot {
  const bot = new Bot(token);
  bot.command("start", async context => {
    await context.reply(
      application.isTelegramUserAuthorized(context.from?.id)
        ? START_MESSAGE
        : "У вас нет доступа к CRM Update Agent.",
    );
  });
  bot.on("message:text", async context => {
    const message = normalizeTelegramText(context.update);
    if (!message) {
      await context.reply("Поддерживаются только текстовые сообщения.");
      return;
    }
    try {
      await context.reply(renderResult(await application.handleTelegramText(message)));
    } catch (error) {
      console.error("crm_telegram_message_failed", {
        errorName: error instanceof Error ? error.name : "UnknownError",
      });
      await context.reply(TECHNICAL_ERROR);
    }
  });
  bot.on("message", async context => {
    await context.reply("Поддерживаются только текстовые сообщения.");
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

import { connectTemporalClient } from "@cirqle/orchestration";
import { WorkflowExecutionAlreadyStartedError } from "@temporalio/client";
import { Bot } from "grammy";

import {
  TaskSecretaryConfigurationError,
  readIngressConfiguration,
} from "./config.js";
import type { TaskProposalDecision } from "./task-proposals.js";
import {
  TASK_PROPOSAL_CALLBACK_DATA,
  escapeTelegramHtml,
} from "./telegram-cards.js";
import {
  decideTaskProposalUpdate,
  taskSecretaryWorkflow,
} from "./temporal/workflow.js";

const TASK_SECRETARY_WORKFLOW_ID = "task-secretary";

async function run(): Promise<void> {
  const configuration = readIngressConfiguration();
  const temporal = await connectTemporalClient(configuration.temporal);
  try {
    await temporal.client.workflow.start(taskSecretaryWorkflow, {
      workflowId: TASK_SECRETARY_WORKFLOW_ID,
      taskQueue: configuration.taskQueue,
      args: [{ scanIntervalMs: configuration.scanIntervalMs }],
    });
  } catch (error) {
    if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
  }
  const workflow = temporal.client.workflow.getHandle(TASK_SECRETARY_WORKFLOW_ID);

  const bot = new Bot(configuration.telegramBotToken);
  const decisions: Record<string, TaskProposalDecision> = {
    [TASK_PROPOSAL_CALLBACK_DATA.approve]: "approve",
    [TASK_PROPOSAL_CALLBACK_DATA.reject]: "reject",
  };
  bot.callbackQuery(Object.keys(decisions), async context => {
    const decision = decisions[context.callbackQuery.data];
    const card = context.callbackQuery.message;
    if (
      !decision ||
      !card ||
      card.chat.type !== "private" ||
      context.from.id !== configuration.reviewerTelegramUserId
    ) {
      await context.answerCallbackQuery({ text: "Нет доступа.", show_alert: true });
      return;
    }
    await context.answerCallbackQuery();
    const result = await workflow.executeUpdate(decideTaskProposalUpdate, {
      args: [{ telegramMessageId: card.message_id, decision }],
      updateId: context.callbackQuery.id,
    });
    if (result.kind === "failed") {
      await context.reply(
        "Не получилось создать карточку в It's a Plan. Нажмите Approve ещё раз.",
        { reply_parameters: { message_id: card.message_id } },
      );
      return;
    }
    await context.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } });
    const reply =
      result.kind === "created"
        ? `✓ Карточка создана: <a href="${escapeTelegramHtml(result.issue.url)}">${escapeTelegramHtml(result.issue.identifier)}</a>`
        : result.kind === "rejected"
          ? "✕ Отклонено, в It's a Plan не попадёт."
          : "Это предложение уже обработано.";
    await context.reply(reply, {
      parse_mode: "HTML",
      reply_parameters: { message_id: card.message_id },
    });
  });
  bot.catch(error => {
    console.error("task_secretary_telegram_update_failed", {
      errorName: error.error instanceof Error ? error.error.name : "UnknownError",
    });
  });

  const stop = async (): Promise<void> => {
    await bot.stop();
  };
  process.once("SIGINT", () => void stop());
  process.once("SIGTERM", () => void stop());
  console.info("task_secretary_ingress_started");
  try {
    await bot.start({ allowed_updates: ["callback_query"] });
  } finally {
    await temporal.close();
  }
}

try {
  await run();
} catch (error) {
  console.error(
    error instanceof TaskSecretaryConfigurationError
      ? error.message
      : "Task Secretary ingress stopped unexpectedly.",
    error instanceof Error ? { errorName: error.name } : undefined,
  );
  process.exitCode = 1;
}

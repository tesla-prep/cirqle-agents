import { connectTemporalClient } from "@cirqle/orchestration";
import {
  WorkflowExecutionAlreadyStartedError,
  type WorkflowHandle,
} from "@temporalio/client";
import {
  Bot,
  type CallbackQueryContext,
  type CommandContext,
  type Context,
} from "grammy";

import {
  TaskSecretaryConfigurationError,
  readIngressConfiguration,
  type TaskSecretaryIngressConfiguration,
} from "./config.js";
import type {
  TaskProposalDecision,
  TaskProposalDecisionResult,
} from "./task-proposals.js";
import { personLabel, telegramPerson, type JoinRequestResult } from "./team.js";
import {
  JOIN_CALLBACK_DATA_PREFIX,
  JOIN_OUTCOME_TEXT,
  TASK_FORWARD_CALLBACK_DATA,
  TASK_PROPOSAL_CALLBACK_DATA,
  escapeTelegramHtml,
  forwardKeyboard,
  taskProposalKeyboard,
} from "./telegram-cards.js";
import {
  decideJoinUpdate,
  decideTaskProposalUpdate,
  requestJoinUpdate,
  taskSecretaryWorkflow,
  teamMembersQuery,
} from "./temporal/workflow.js";

type SecretaryWorkflow = WorkflowHandle<typeof taskSecretaryWorkflow>;

const DECISIONS: Readonly<Record<string, TaskProposalDecision>> = {
  [TASK_PROPOSAL_CALLBACK_DATA.approve]: "approve",
  [TASK_PROPOSAL_CALLBACK_DATA.reject]: "reject",
  [TASK_PROPOSAL_CALLBACK_DATA.not_mine]: "not_mine",
};

const FORWARD_TO = new RegExp(`^${TASK_FORWARD_CALLBACK_DATA.toPrefix}(\\d+)$`);
const JOIN_DECISION = new RegExp(
  `^(${JOIN_CALLBACK_DATA_PREFIX.add}|${JOIN_CALLBACK_DATA_PREFIX.deny})(\\d+)$`,
);

const JOIN_REPLIES: Readonly<Record<JoinRequestResult["kind"], string>> = {
  requested: "Запрос отправлен. После подтверждения сюда начнут приходить ваши задачи.",
  waiting: "Запрос уже отправлен, ждём подтверждения.",
  member: "Вы уже в списке: ваши задачи приходят сюда.",
  denied: JOIN_OUTCOME_TEXT.declined,
  failed: "Не получилось отправить запрос. Отправьте /start ещё раз.",
};

function decisionReply(result: TaskProposalDecisionResult): string {
  switch (result.kind) {
    case "created":
      return `✓ Карточка создана: <a href="${escapeTelegramHtml(result.issue.url)}">${escapeTelegramHtml(result.issue.identifier)}</a>`;
    case "rejected":
      return "✕ Отклонено, в It's a Plan не попадёт.";
    case "returned":
      return "↩ Вернул на разбор.";
    case "forwarded":
      return `↪ Переслано: ${escapeTelegramHtml(result.to)}`;
    case "denied":
      return "Нет доступа.";
    default:
      return "Это предложение уже обработано.";
  }
}

async function deny(context: CallbackQueryContext<Context>): Promise<void> {
  await context.answerCallbackQuery({ text: "Нет доступа.", show_alert: true });
}

function privateCard(context: CallbackQueryContext<Context>): number | undefined {
  const card = context.callbackQuery.message;
  return card && card.chat.type === "private" ? card.message_id : undefined;
}

async function handleTaskDecision(
  context: CallbackQueryContext<Context>,
  configuration: TaskSecretaryIngressConfiguration,
  workflow: SecretaryWorkflow,
  decision: TaskProposalDecision | undefined,
  forwardTo?: number,
): Promise<void> {
  const telegramMessageId = privateCard(context);
  if (!decision || telegramMessageId === undefined) return await deny(context);
  await context.answerCallbackQuery();
  const result = await workflow.executeUpdate(decideTaskProposalUpdate, {
    args: [
      {
        telegramUserId: context.from.id,
        isReviewer: context.from.id === configuration.reviewerTelegramUserId,
        telegramMessageId,
        decision,
        ...(forwardTo === undefined ? {} : { forwardTo }),
      },
    ],
    updateId: context.callbackQuery.id,
  });
  if (result.kind === "failed") {
    await context.reply(
      "Не получилось создать карточку в It's a Plan. Нажмите «Согласен» ещё раз.",
      { reply_parameters: { message_id: telegramMessageId } },
    );
    return;
  }
  if (result.kind !== "denied") {
    await context.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } });
  }
  await context.reply(decisionReply(result), {
    parse_mode: "HTML",
    reply_parameters: { message_id: telegramMessageId },
  });
}

async function handleForwardMenu(
  context: CallbackQueryContext<Context>,
  configuration: TaskSecretaryIngressConfiguration,
  workflow: SecretaryWorkflow,
  open: boolean,
): Promise<void> {
  if (
    privateCard(context) === undefined ||
    context.from.id !== configuration.reviewerTelegramUserId
  ) {
    return await deny(context);
  }
  await context.answerCallbackQuery();
  await context.editMessageReplyMarkup({
    reply_markup: open
      ? forwardKeyboard(await workflow.query(teamMembersQuery))
      : taskProposalKeyboard("reviewer", true),
  });
}

async function handleJoinDecision(
  context: CallbackQueryContext<Context>,
  configuration: TaskSecretaryIngressConfiguration,
  workflow: SecretaryWorkflow,
): Promise<void> {
  const [, action, telegramUserId] = JOIN_DECISION.exec(context.callbackQuery.data) ?? [];
  const telegramMessageId = privateCard(context);
  if (
    !action ||
    !telegramUserId ||
    telegramMessageId === undefined ||
    context.from.id !== configuration.reviewerTelegramUserId
  ) {
    return await deny(context);
  }
  await context.answerCallbackQuery();
  const result = await workflow.executeUpdate(decideJoinUpdate, {
    args: [
      {
        telegramUserId: Number(telegramUserId),
        approve: action === JOIN_CALLBACK_DATA_PREFIX.add,
      },
    ],
    updateId: context.callbackQuery.id,
  });
  await context.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } });
  const reply =
    result.kind === "missing"
      ? "Этот запрос уже обработан."
      : `${result.kind === "added" ? "✓ В списке" : "✕ Не добавлен"}: ${personLabel(result.person)}`;
  await context.reply(reply, { reply_parameters: { message_id: telegramMessageId } });
}

async function handleStart(
  context: CommandContext<Context>,
  configuration: TaskSecretaryIngressConfiguration,
  workflow: SecretaryWorkflow,
): Promise<void> {
  if (context.chat.type !== "private" || !context.from) return;
  if (context.from.id === configuration.reviewerTelegramUserId) {
    await context.reply("Сюда приходят задачи на разбор.");
    return;
  }
  const result = await workflow.executeUpdate(requestJoinUpdate, {
    args: [telegramPerson(context.from)],
  });
  await context.reply(JOIN_REPLIES[result.kind]);
}

async function run(): Promise<void> {
  const configuration = readIngressConfiguration();
  const temporal = await connectTemporalClient(configuration.temporal);
  try {
    await temporal.client.workflow.start(taskSecretaryWorkflow, {
      workflowId: configuration.workflowId,
      taskQueue: configuration.taskQueue,
      args: [{ scanIntervalMs: configuration.scanIntervalMs }],
    });
  } catch (error) {
    if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
  }
  const workflow = temporal.client.workflow.getHandle<typeof taskSecretaryWorkflow>(
    configuration.workflowId,
  );

  const bot = new Bot(configuration.telegramBotToken);
  bot.command("start", async context => {
    await handleStart(context, configuration, workflow);
  });
  bot.callbackQuery(Object.keys(DECISIONS), async context => {
    await handleTaskDecision(context, configuration, workflow, DECISIONS[context.callbackQuery.data]);
  });
  bot.callbackQuery(FORWARD_TO, async context => {
    await handleTaskDecision(context, configuration, workflow, "forward", Number(context.match[1]));
  });
  bot.callbackQuery(TASK_FORWARD_CALLBACK_DATA.open, async context => {
    await handleForwardMenu(context, configuration, workflow, true);
  });
  bot.callbackQuery(TASK_FORWARD_CALLBACK_DATA.back, async context => {
    await handleForwardMenu(context, configuration, workflow, false);
  });
  bot.callbackQuery(JOIN_DECISION, async context => {
    await handleJoinDecision(context, configuration, workflow);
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
    await bot.start({ allowed_updates: ["callback_query", "message"] });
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

import { InlineKeyboard, type Api } from "grammy";

import type {
  TaskProposalDecision,
  TaskProposalDraft,
} from "./task-proposals.js";
import { personLabel, type TelegramPerson } from "./team.js";

export const TASK_PROPOSAL_CALLBACK_DATA: Readonly<
  Record<Exclude<TaskProposalDecision, "forward">, string>
> = {
  approve: "task:approve",
  reject: "task:reject",
  not_mine: "task:not-mine",
};

export const TASK_FORWARD_CALLBACK_DATA = {
  open: "task:forward",
  back: "task:back",
  toPrefix: "task:to:",
} as const;

export const JOIN_CALLBACK_DATA_PREFIX = { add: "team:add:", deny: "team:deny:" } as const;

export function escapeTelegramHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function taskProposalKeyboard(
  recipient: "reviewer" | "member",
  canForward: boolean,
): InlineKeyboard {
  const keyboard = new InlineKeyboard()
    .text("✓ Согласен", TASK_PROPOSAL_CALLBACK_DATA.approve)
    .success()
    .text("✕ Не задача", TASK_PROPOSAL_CALLBACK_DATA.reject)
    .danger();
  if (recipient === "member") return keyboard.text("↩ Не моё", TASK_PROPOSAL_CALLBACK_DATA.not_mine);
  return canForward ? keyboard.text("↪ Переслать", TASK_FORWARD_CALLBACK_DATA.open) : keyboard;
}

export function forwardKeyboard(members: readonly TelegramPerson[]): InlineKeyboard {
  const keyboard = new InlineKeyboard();
  for (const member of members) {
    keyboard.text(member.name, `${TASK_FORWARD_CALLBACK_DATA.toPrefix}${member.telegramUserId}`).row();
  }
  return keyboard.text("← Назад", TASK_FORWARD_CALLBACK_DATA.back);
}

export function renderTaskProposalCard(
  proposal: TaskProposalDraft,
  timeZone: string,
): string {
  const sentAt = new Intl.DateTimeFormat("ru-RU", {
    timeZone,
    day: "numeric",
    month: "long",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(proposal.sentAt));
  const dueDate = proposal.dueDate
    ? new Intl.DateTimeFormat("ru-RU", {
        timeZone: "UTC",
        weekday: "short",
        day: "numeric",
        month: "long",
      }).format(new Date(`${proposal.dueDate}T00:00:00Z`))
    : undefined;
  return [
    ...(proposal.note ? [`<i>${escapeTelegramHtml(proposal.note)}</i>`, ""] : []),
    `<b>${escapeTelegramHtml(proposal.title)}</b>`,
    "",
    escapeTelegramHtml(proposal.summary),
    "",
    ...(proposal.assignee
      ? [`<b>Кто:</b> ${escapeTelegramHtml(proposal.assignee)}`]
      : []),
    ...(proposal.routing
      ? [`<b>Почему:</b> ${escapeTelegramHtml(proposal.routing.reason)}`]
      : []),
    ...(dueDate ? [`<b>Срок:</b> ${dueDate}`] : []),
    `<b>${escapeTelegramHtml(proposal.author)}</b> в «${escapeTelegramHtml(proposal.chatTitle)}», ${sentAt}:`,
    `<blockquote>${escapeTelegramHtml(proposal.quote)}</blockquote>`,
    ...(proposal.messageLink
      ? [`<a href="${escapeTelegramHtml(proposal.messageLink)}">Открыть сообщение</a>`]
      : []),
  ].join("\n");
}

export async function sendTaskProposalCard(
  api: Api,
  telegramUserId: number,
  proposal: TaskProposalDraft,
  timeZone: string,
  keyboard: InlineKeyboard,
): Promise<number> {
  const message = await api.sendMessage(
    telegramUserId,
    renderTaskProposalCard(proposal, timeZone),
    {
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      reply_markup: keyboard,
    },
  );
  return message.message_id;
}

export async function sendJoinRequest(
  api: Api,
  reviewerTelegramUserId: number,
  person: TelegramPerson,
): Promise<void> {
  await api.sendMessage(
    reviewerTelegramUserId,
    `Добавить в разбор задач: <b>${escapeTelegramHtml(personLabel(person))}</b>?`,
    {
      parse_mode: "HTML",
      reply_markup: new InlineKeyboard()
        .text("Да", `${JOIN_CALLBACK_DATA_PREFIX.add}${person.telegramUserId}`)
        .success()
        .text("Нет", `${JOIN_CALLBACK_DATA_PREFIX.deny}${person.telegramUserId}`)
        .danger(),
    },
  );
}

export async function closeTaskProposalCard(
  api: Api,
  telegramUserId: number,
  telegramMessageId: number,
  note: string,
): Promise<void> {
  await api.editMessageReplyMarkup(telegramUserId, telegramMessageId, {
    reply_markup: { inline_keyboard: [] },
  });
  await api.sendMessage(telegramUserId, note, {
    reply_parameters: { message_id: telegramMessageId },
  });
}

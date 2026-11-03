import { InlineKeyboard, type Api } from "grammy";

import type {
  TaskProposalDecision,
  TaskProposalDraft,
} from "./task-proposals.js";

export const TASK_PROPOSAL_CALLBACK_DATA: Readonly<
  Record<TaskProposalDecision, string>
> = {
  approve: "task:approve",
  reject: "task:reject",
};

export function escapeTelegramHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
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
    `<b>${escapeTelegramHtml(proposal.title)}</b>`,
    "",
    escapeTelegramHtml(proposal.summary),
    "",
    ...(proposal.assignee
      ? [`<b>Кто:</b> ${escapeTelegramHtml(proposal.assignee)}`]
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
  reviewerTelegramUserId: number,
  proposal: TaskProposalDraft,
  timeZone: string,
): Promise<number> {
  const message = await api.sendMessage(
    reviewerTelegramUserId,
    renderTaskProposalCard(proposal, timeZone),
    {
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      reply_markup: new InlineKeyboard()
        .text("✓ Approve", TASK_PROPOSAL_CALLBACK_DATA.approve)
        .success()
        .text("✕ Reject", TASK_PROPOSAL_CALLBACK_DATA.reject)
        .danger(),
    },
  );
  return message.message_id;
}

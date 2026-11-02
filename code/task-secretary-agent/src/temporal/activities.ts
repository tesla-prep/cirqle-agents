import type { Api } from "grammy";

import type { PlanBoard } from "../plan-board.js";
import { parseChatDay } from "../qbrain-chat-day.js";
import type { QBrainChats } from "../qbrain-chats.js";
import type { TaskExtractor } from "../task-extraction.js";
import {
  taskTitleKey,
  type CreatedPlanIssue,
  type QBrainChatCursor,
  type TaskProposalDraft,
} from "../task-proposals.js";
import { sendTaskProposalCard } from "../telegram-cards.js";

interface ChatScanInput {
  cursor: QBrainChatCursor;
  knownTaskTitles: string[];
}

interface ChatScanResult {
  cursor: QBrainChatCursor;
  drafts: TaskProposalDraft[];
}

export interface TaskSecretaryActivities {
  scanChatsForTasks(input: ChatScanInput): Promise<ChatScanResult>;
  sendTaskProposalCard(proposal: TaskProposalDraft): Promise<number>;
  createPlanIssue(proposal: TaskProposalDraft): Promise<CreatedPlanIssue>;
}

export function createTaskSecretaryActivities(dependencies: {
  qbrain: QBrainChats;
  extractor: TaskExtractor;
  plan: PlanBoard;
  telegram: Api;
  reviewerTelegramUserId: number;
  timeZone: string;
}): TaskSecretaryActivities {
  const { qbrain, extractor, plan, telegram } = dependencies;
  return {
    async scanChatsForTasks({ cursor, knownTaskTitles }) {
      const pages = await qbrain.listChatDaysUpdatedAfter(cursor);
      const last = pages.at(-1);
      if (!last) return { cursor, drafts: [] };
      const knownTasks = [...(await plan.listOpenIssueTitles()), ...knownTaskTitles];
      const knownKeys = new Set(knownTasks.map(taskTitleKey));
      const lastMessageIdByChat = { ...cursor.lastMessageIdByChat };
      const drafts: TaskProposalDraft[] = [];
      const pagesInChatOrder = [...pages].sort((left, right) =>
        left.slug.localeCompare(right.slug),
      );
      for (const page of pagesInChatOrder) {
        const day = parseChatDay(await qbrain.readChatDay(page));
        const lastSeen = lastMessageIdByChat[day.chatId];
        const fresh = day.messages.filter(message =>
          lastSeen === undefined
            ? message.sentAt > cursor.updatedAfter
            : message.messageId > lastSeen,
        );
        if (fresh.length === 0) continue;
        lastMessageIdByChat[day.chatId] = Math.max(
          lastSeen ?? 0,
          ...fresh.map(message => message.messageId),
        );
        const extracted = await extractor.extract(day, fresh, knownTasks);
        drafts.push(
          ...extracted.filter(draft => !knownKeys.has(taskTitleKey(draft.title))),
        );
      }
      return {
        cursor: {
          updatedAfter: last.updatedAt,
          updatedAfterSlug: last.slug,
          lastMessageIdByChat,
        },
        drafts,
      };
    },
    async sendTaskProposalCard(proposal) {
      return await sendTaskProposalCard(
        telegram,
        dependencies.reviewerTelegramUserId,
        proposal,
        dependencies.timeZone,
      );
    },
    async createPlanIssue(proposal) {
      return await plan.createIssue(proposal);
    },
  };
}

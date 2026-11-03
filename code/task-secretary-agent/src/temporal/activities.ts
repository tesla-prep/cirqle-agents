import type { Api } from "grammy";

import type { PlanBoard } from "../plan-board.js";
import { parseChatDay } from "../qbrain-chat-day.js";
import type { QBrainChats } from "../qbrain-chats.js";
import type { TaskExtractor } from "../task-extraction.js";
import {
  knownTask,
  type ChatDay,
  type ChatMessage,
  type CreatedPlanIssue,
  type KnownTask,
  type QBrainChatCursor,
  type TaskProposalDraft,
  type WaitingMedia,
} from "../task-proposals.js";
import { sendTaskProposalCard } from "../telegram-cards.js";

interface ChatScanInput {
  cursor: QBrainChatCursor;
  knownTasks: KnownTask[];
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

interface TaskSecretaryDependencies {
  qbrain: QBrainChats;
  extractor: TaskExtractor;
  plan: PlanBoard;
  telegram: Api;
  reviewerTelegramUserId: number;
  timeZone: string;
}

const MEDIA_WAIT_MS = 24 * 60 * 60 * 1_000;

function messagesToRead(
  day: ChatDay,
  cursor: Omit<QBrainChatCursor, "updatedAfter" | "updatedAfterSlug">,
): { fresh: ChatMessage[]; read: ChatMessage[]; waiting: WaitingMedia[] } {
  const lastSeen = cursor.lastMessageIdByChat[day.chatId];
  const fresh = day.messages.filter(message =>
    lastSeen === undefined
      ? Date.parse(message.sentAt) > Date.parse(cursor.startedAt)
      : message.messageId > lastSeen,
  );
  const waited = cursor.waitingMediaByChat[day.chatId] ?? [];
  const ready = day.messages.filter(
    message =>
      !message.mediaPending && waited.some(media => media.messageId === message.messageId),
  );
  const waiting = [
    ...waited.filter(media => !ready.some(message => message.messageId === media.messageId)),
    ...fresh
      .filter(message => message.mediaPending)
      .map(({ messageId, sentAt }) => ({ messageId, sentAt })),
  ];
  const read = [...ready, ...fresh.filter(message => message.text || message.attachments)];
  return { fresh, read, waiting };
}

function unexpired(
  waitingMediaByChat: Record<string, WaitingMedia[]>,
  now: number,
): Record<string, WaitingMedia[]> {
  return Object.fromEntries(
    Object.entries(waitingMediaByChat)
      .map(([chatId, waiting]): [string, WaitingMedia[]] => [
        chatId,
        waiting.filter(media => now - Date.parse(media.sentAt) < MEDIA_WAIT_MS),
      ])
      .filter(([, waiting]) => waiting.length > 0),
  );
}

async function scanChatsForTasks(
  { qbrain, extractor, plan }: TaskSecretaryDependencies,
  { cursor, knownTasks: undecided }: ChatScanInput,
): Promise<ChatScanResult> {
  const pages = await qbrain.listChatDaysUpdatedAfter(cursor);
  const last = pages.at(-1);
  if (!last) return { cursor, drafts: [] };
  const knownTasks = [...(await plan.listOpenTasks()), ...undecided];
  const now = Date.now();
  const lastMessageIdByChat = { ...cursor.lastMessageIdByChat };
  const waitingMediaByChat = { ...cursor.waitingMediaByChat };
  const drafts: TaskProposalDraft[] = [];
  const pagesInChatOrder = [...pages].sort((left, right) =>
    left.slug.localeCompare(right.slug),
  );
  for (const page of pagesInChatOrder) {
    const markdown = await qbrain.readChatDay(page);
    if (markdown === undefined) continue;
    const day = parseChatDay(markdown);
    const { fresh, read, waiting } = messagesToRead(
      day,
      { startedAt: cursor.startedAt, lastMessageIdByChat, waitingMediaByChat },
    );
    waitingMediaByChat[day.chatId] = waiting;
    if (fresh.length > 0) {
      lastMessageIdByChat[day.chatId] = Math.max(
        lastMessageIdByChat[day.chatId] ?? 0,
        ...fresh.map(message => message.messageId),
      );
    }
    if (read.length === 0) continue;
    const extracted = await extractor.extract(day, read, knownTasks);
    drafts.push(...extracted);
    knownTasks.push(...extracted.map(knownTask));
  }
  return {
    cursor: {
      startedAt: cursor.startedAt,
      updatedAfter: last.updatedAt,
      updatedAfterSlug: last.slug,
      lastMessageIdByChat,
      waitingMediaByChat: unexpired(waitingMediaByChat, now),
    },
    drafts,
  };
}

export function createTaskSecretaryActivities(
  dependencies: TaskSecretaryDependencies,
): TaskSecretaryActivities {
  return {
    async scanChatsForTasks(input) {
      return await scanChatsForTasks(dependencies, input);
    },
    async sendTaskProposalCard(proposal) {
      return await sendTaskProposalCard(
        dependencies.telegram,
        dependencies.reviewerTelegramUserId,
        proposal,
        dependencies.timeZone,
      );
    },
    async createPlanIssue(proposal) {
      return await dependencies.plan.createIssue(proposal);
    },
  };
}

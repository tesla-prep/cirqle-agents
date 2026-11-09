import type { Api } from "grammy";

import {
  routingExamples,
  type DecisionRecord,
  type RoutingExample,
  type UnansweredCard,
} from "../decision-journal.js";
import type { PlanBoard } from "../plan-board.js";
import { parseChatDay } from "../qbrain-chat-day.js";
import type { QBrainChats } from "../qbrain-chats.js";
import type { TaskExtractor } from "../task-extraction.js";
import type { TaskRouter } from "../task-routing.js";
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
import {
  JOIN_OUTCOME_TEXT,
  sendJoinRequest,
  sendTaskProposalCard,
  taskProposalKeyboard,
} from "../telegram-cards.js";
import { telegramPerson, type TelegramPerson } from "../team.js";
import { weeklySummary } from "../weekly-summary.js";

interface ChatScanInput {
  cursor: QBrainChatCursor;
  knownTasks: KnownTask[];
  team: TelegramPerson[];
  pastDecisions: DecisionRecord[];
}

interface WeeklySummaryInput {
  records: DecisionRecord[];
  unanswered: UnansweredCard[];
  team: TelegramPerson[];
  from: string;
  to: string;
}

interface ChatScanResult {
  cursor: QBrainChatCursor;
  drafts: TaskProposalDraft[];
}

export interface TaskSecretaryActivities {
  scanChatsForTasks(input: ChatScanInput): Promise<ChatScanResult>;
  sendTaskProposalCard(proposal: TaskProposalDraft, canForward: boolean): Promise<number>;
  createPlanIssue(proposal: TaskProposalDraft): Promise<CreatedPlanIssue>;
  sendJoinRequest(person: TelegramPerson): Promise<void>;
  sendJoinOutcome(input: { telegramUserId: number; added: boolean }): Promise<void>;
  sendWeeklySummary(input: WeeklySummaryInput): Promise<void>;
}

interface TaskSecretaryDependencies {
  qbrain: QBrainChats;
  extractor: TaskExtractor;
  router: TaskRouter;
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

async function reviewer({
  telegram,
  reviewerTelegramUserId,
}: TaskSecretaryDependencies): Promise<TelegramPerson> {
  const chat = await telegram.getChat(reviewerTelegramUserId);
  if (chat.type !== "private") throw new Error("Reviewer chat is not a private chat.");
  return telegramPerson(chat);
}

async function routeDrafts(
  router: TaskRouter,
  day: ChatDay,
  drafts: readonly TaskProposalDraft[],
  people: readonly TelegramPerson[],
  examples: readonly RoutingExample[],
): Promise<TaskProposalDraft[]> {
  if (people.length === 0) return [...drafts];
  const routed: TaskProposalDraft[] = [];
  for (const draft of drafts) {
    routed.push({ ...draft, routing: await router.route(day, draft, people, examples) });
  }
  return routed;
}

async function scanChatsForTasks(
  dependencies: TaskSecretaryDependencies,
  { cursor, knownTasks: undecided, team, pastDecisions }: ChatScanInput,
): Promise<ChatScanResult> {
  const { qbrain, extractor, plan, router } = dependencies;
  const pages = await qbrain.listChatDaysUpdatedAfter(cursor);
  const last = pages.at(-1);
  if (!last) return { cursor, drafts: [] };
  const people = team.length > 0 ? [await reviewer(dependencies), ...team] : [];
  const examples = routingExamples(pastDecisions, people);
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
    drafts.push(...(await routeDrafts(router, day, extracted, people, examples)));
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
    async sendTaskProposalCard(proposal, canForward) {
      const member = proposal.recipientTelegramUserId;
      return await sendTaskProposalCard(
        dependencies.telegram,
        member ?? dependencies.reviewerTelegramUserId,
        proposal,
        dependencies.timeZone,
        taskProposalKeyboard(member === undefined ? "reviewer" : "member", canForward),
      );
    },
    async createPlanIssue(proposal) {
      return await dependencies.plan.createIssue(proposal);
    },
    async sendJoinRequest(person) {
      await sendJoinRequest(dependencies.telegram, dependencies.reviewerTelegramUserId, person);
    },
    async sendJoinOutcome({ telegramUserId, added }) {
      await dependencies.telegram.sendMessage(
        telegramUserId,
        added ? JOIN_OUTCOME_TEXT.added : JOIN_OUTCOME_TEXT.declined,
      );
    },
    async sendWeeklySummary({ records, unanswered, team, from, to }) {
      const text = weeklySummary(
        records,
        [await reviewer(dependencies), ...team],
        { from, to },
        dependencies.timeZone,
        unanswered,
      );
      if (text === null) return;
      await dependencies.telegram.sendMessage(dependencies.reviewerTelegramUserId, text, {
        parse_mode: "HTML",
      });
    },
  };
}

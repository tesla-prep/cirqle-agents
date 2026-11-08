export interface ChatMessage {
  messageId: number;
  sentAt: string;
  author: string;
  text: string;
  attachments: string;
  mediaPending: boolean;
}

export interface ChatDay {
  chatId: string;
  chatTitle: string;
  chatType: string;
  messages: ChatMessage[];
}

export interface TaskProposalDraft {
  proposalKey: string;
  chatId: string;
  chatTitle: string;
  messageId: number;
  messageLink: string | null;
  sentAt: string;
  author: string;
  quote: string;
  title: string;
  summary: string;
  assignee: string | null;
  dueDate: string | null;
  routing?: TaskRouting;
  recipientTelegramUserId?: number | undefined;
  note?: string;
  forwarded?: true | undefined;
}

export interface TaskRouting {
  picked: number | null;
  reason: string;
}

export interface KnownTask {
  title: string;
  assignee: string | null;
  dueDate: string | null;
  summary: string;
}

export function knownTask(proposal: TaskProposalDraft): KnownTask {
  return {
    title: proposal.title,
    assignee: proposal.assignee,
    dueDate: proposal.dueDate,
    summary: proposal.summary,
  };
}

export interface PendingTaskProposal extends TaskProposalDraft {
  telegramMessageId: number;
  deliveredAt?: string;
}

export interface WaitingMedia {
  messageId: number;
  sentAt: string;
}

export interface QBrainChatCursor {
  startedAt: string;
  updatedAfter: string;
  updatedAfterSlug: string;
  lastMessageIdByChat: Record<string, number>;
  waitingMediaByChat: Record<string, WaitingMedia[]>;
}

export interface CreatedPlanIssue {
  identifier: string;
  url: string;
}

export type TaskProposalDecision = "approve" | "reject" | "not_mine" | "forward";

export type TaskProposalDecisionResult =
  | { kind: "created"; issue: CreatedPlanIssue }
  | { kind: "rejected" }
  | { kind: "returned" }
  | { kind: "forwarded"; to: string }
  | { kind: "missing" }
  | { kind: "failed" }
  | { kind: "denied" };

export function taskTitleKey(title: string): string {
  return title
    .toLowerCase()
    .replaceAll("ё", "е")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function telegramMessageLink(
  chatId: string,
  messageId: number,
): string | null {
  return chatId.startsWith("-100")
    ? `https://t.me/c/${chatId.slice(4)}/${messageId}`
    : null;
}

export function proposalSourceMarker(
  proposal: Pick<TaskProposalDraft, "proposalKey">,
): string {
  return `Telegram ${proposal.proposalKey}`;
}

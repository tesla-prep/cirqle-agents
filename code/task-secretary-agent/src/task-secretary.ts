import {
  JOURNAL_LIMIT,
  recentRoutingRecords,
  type DecisionKind,
  type DecisionRecord,
} from "./decision-journal.js";
import {
  knownTask,
  taskTitleKey,
  type PendingTaskProposal,
  type QBrainChatCursor,
  type TaskProposalDecision,
  type TaskProposalDecisionResult,
  type TaskProposalDraft,
} from "./task-proposals.js";
import {
  teamMembers,
  type JoinDecisionResult,
  type JoinRequestResult,
  type TeamPerson,
  type TelegramPerson,
} from "./team.js";
import type { TaskSecretaryActivities } from "./temporal/activities.js";

export interface TaskSecretaryState {
  cursor: QBrainChatCursor;
  pending: PendingTaskProposal[];
  unsent: TaskProposalDraft[];
  team: TeamPerson[];
  journal: DecisionRecord[];
  summarySentAt: string;
}

export type StoredTaskSecretaryState = Omit<
  TaskSecretaryState,
  "team" | "journal" | "summarySentAt"
> &
  Partial<Pick<TaskSecretaryState, "team" | "journal" | "summarySentAt">>;

export interface TaskProposalDecisionInput {
  telegramUserId: number;
  isReviewer: boolean;
  telegramMessageId: number;
  decision: TaskProposalDecision;
  forwardTo?: number;
}

export interface JoinDecisionInput {
  telegramUserId: number;
  approve: boolean;
}

const ANSWER_WAIT_MS = 24 * 60 * 60 * 1_000;
const SUMMARY_INTERVAL_MS = 7 * 24 * 60 * 60 * 1_000;

export function initialTaskSecretaryState(now: number): TaskSecretaryState {
  return {
    cursor: {
      startedAt: new Date(now).toISOString(),
      updatedAfter: new Date(now).toISOString(),
      updatedAfterSlug: "",
      lastMessageIdByChat: {},
      waitingMediaByChat: {},
    },
    pending: [],
    unsent: [],
    team: [],
    journal: [],
    summarySentAt: new Date(now).toISOString(),
  };
}

export function restoreTaskSecretaryState(
  state: StoredTaskSecretaryState,
  now: number,
): TaskSecretaryState {
  return { team: [], journal: [], summarySentAt: new Date(now).toISOString(), ...state };
}

export class TaskSecretary {
  private readonly approving = new Set<string>();

  constructor(
    readonly state: TaskSecretaryState,
    private readonly activities: TaskSecretaryActivities,
    private readonly warn: (event: string) => void,
    private readonly now: () => number = Date.now,
  ) {}

  members(): TelegramPerson[] {
    return teamMembers(this.state.team);
  }

  async decide(input: TaskProposalDecisionInput): Promise<TaskProposalDecisionResult> {
    const { telegramUserId, isReviewer, decision, forwardTo } = input;
    const allowed = isReviewer
      ? decision !== "not_mine" && (decision !== "forward" || this.member(forwardTo) !== undefined)
      : decision !== "forward" && this.member(telegramUserId) !== undefined;
    if (!allowed) return { kind: "denied" };
    const recipient = isReviewer ? undefined : telegramUserId;
    const proposal = this.state.pending.find(
      pending =>
        pending.telegramMessageId === input.telegramMessageId &&
        pending.recipientTelegramUserId === recipient,
    );
    if (!proposal || this.approving.has(proposal.proposalKey)) return { kind: "missing" };
    if (decision === "approve") return await this.approve(proposal, telegramUserId);
    if (decision === "reject") {
      this.settle(proposal, telegramUserId, "reject");
      return { kind: "rejected" };
    }
    if (decision === "not_mine") {
      this.settle(proposal, telegramUserId, "not_mine");
      await this.handOver(proposal, undefined, `${this.member(telegramUserId)?.name}: не моё`);
      return { kind: "returned" };
    }
    const target = this.member(forwardTo);
    if (!target) return { kind: "denied" };
    this.settle(proposal, telegramUserId, "forward", target.telegramUserId);
    await this.handOver(proposal, target.telegramUserId, "Переслано вам на разбор");
    return { kind: "forwarded", to: target.name };
  }

  async requestJoin(person: TelegramPerson): Promise<JoinRequestResult> {
    const known = this.state.team.find(entry => entry.telegramUserId === person.telegramUserId);
    if (known) return { kind: known.status === "requested" ? "waiting" : known.status };
    const entry: TeamPerson = { ...person, status: "requested" };
    this.state.team.push(entry);
    try {
      await this.activities.sendJoinRequest(person);
      return { kind: "requested" };
    } catch {
      this.state.team = this.state.team.filter(other => other !== entry);
      this.warn("task_secretary_join_request_failed");
      return { kind: "failed" };
    }
  }

  decideJoin({ telegramUserId, approve }: JoinDecisionInput): JoinDecisionResult {
    const entry = this.state.team.find(
      person => person.telegramUserId === telegramUserId && person.status === "requested",
    );
    if (!entry) return { kind: "missing" };
    entry.status = approve ? "member" : "denied";
    const { name, username } = entry;
    return { kind: approve ? "added" : "declined", person: { telegramUserId, name, username } };
  }

  async scan(): Promise<void> {
    try {
      const result = await this.activities.scanChatsForTasks({
        cursor: this.state.cursor,
        knownTasks: [...this.state.pending, ...this.state.unsent].map(knownTask),
        team: this.members(),
        pastDecisions: recentRoutingRecords(this.state.journal),
      });
      this.state.cursor = result.cursor;
      this.queue(result.drafts);
    } catch {
      this.warn("task_secretary_scan_failed");
    }
    await this.returnUnanswered();
    for (const draft of [...this.state.unsent]) await this.deliver(draft);
    await this.sendWeeklySummary();
  }

  private member(telegramUserId: number | undefined): TelegramPerson | undefined {
    return this.members().find(person => person.telegramUserId === telegramUserId);
  }

  private async approve(
    proposal: PendingTaskProposal,
    telegramUserId: number,
  ): Promise<TaskProposalDecisionResult> {
    this.approving.add(proposal.proposalKey);
    try {
      const issue = await this.activities.createPlanIssue(proposal);
      this.settle(proposal, telegramUserId, "approve");
      return { kind: "created", issue };
    } catch {
      this.warn("task_secretary_plan_issue_failed");
      return { kind: "failed" };
    } finally {
      this.approving.delete(proposal.proposalKey);
    }
  }

  private settle(
    proposal: PendingTaskProposal,
    by: number,
    decision: DecisionKind,
    forwardedTo: number | null = null,
  ): void {
    this.state.pending = this.state.pending.filter(pending => pending !== proposal);
    this.state.journal = [
      ...this.state.journal,
      {
        proposalKey: proposal.proposalKey,
        title: proposal.title,
        chatTitle: proposal.chatTitle,
        routing: proposal.routing ?? null,
        by,
        decision,
        forwardedTo,
        at: new Date(this.now()).toISOString(),
      },
    ].slice(-JOURNAL_LIMIT);
  }

  private async handOver(
    proposal: PendingTaskProposal,
    recipientTelegramUserId: number | undefined,
    note: string,
  ): Promise<void> {
    await this.deliver({ ...proposal, recipientTelegramUserId, note });
  }

  private queue(drafts: readonly TaskProposalDraft[]): void {
    const known = new Set<string>();
    for (const draft of drafts) {
      const key = `${taskTitleKey(draft.title)}/${taskTitleKey(draft.assignee ?? "")}`;
      if (known.has(key)) continue;
      known.add(key);
      const picked = this.member(draft.routing?.picked ?? undefined);
      this.state.unsent.push(
        picked ? { ...draft, recipientTelegramUserId: picked.telegramUserId } : draft,
      );
    }
  }

  private async returnUnanswered(): Promise<void> {
    const now = this.now();
    for (const proposal of [...this.state.pending]) {
      const telegramUserId = proposal.recipientTelegramUserId;
      const deliveredAt = Date.parse(proposal.deliveredAt ?? "");
      if (telegramUserId === undefined || !(now - deliveredAt >= ANSWER_WAIT_MS)) continue;
      if (!this.state.pending.includes(proposal) || this.approving.has(proposal.proposalKey)) {
        continue;
      }
      this.settle(proposal, telegramUserId, "timeout");
      try {
        await this.activities.closeTaskProposalCard({
          telegramUserId,
          telegramMessageId: proposal.telegramMessageId,
          note: "⌛ Нет ответа за 24 часа, карточка передана на разбор.",
        });
      } catch {
        this.warn("task_secretary_card_close_failed");
      }
      const name = this.member(telegramUserId)?.name ?? `id ${telegramUserId}`;
      await this.handOver(proposal, undefined, `${name}: нет ответа за 24 часа`);
    }
  }

  private async deliver(draft: TaskProposalDraft): Promise<void> {
    const canForward = draft.recipientTelegramUserId === undefined && this.members().length > 0;
    try {
      const telegramMessageId = await this.activities.sendTaskProposalCard(draft, canForward);
      this.state.unsent = this.state.unsent.filter(unsent => unsent !== draft);
      this.state.pending.push({
        ...draft,
        telegramMessageId,
        deliveredAt: new Date(this.now()).toISOString(),
      });
    } catch {
      if (!this.state.unsent.includes(draft)) this.state.unsent.push(draft);
      this.warn("task_secretary_card_delivery_failed");
    }
  }

  private async sendWeeklySummary(): Promise<void> {
    const now = this.now();
    const from = this.state.summarySentAt;
    if (now - Date.parse(from) < SUMMARY_INTERVAL_MS) return;
    const to = new Date(now).toISOString();
    try {
      await this.activities.sendWeeklySummary({
        records: this.state.journal.filter(record => record.at >= from),
        team: this.members(),
        from,
        to,
      });
      this.state.summarySentAt = to;
    } catch {
      this.warn("task_secretary_summary_failed");
    }
  }
}

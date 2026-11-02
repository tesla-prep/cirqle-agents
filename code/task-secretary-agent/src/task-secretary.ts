import {
  REJECTED_TASK_MEMORY_MS,
  taskTitleKey,
  type PendingTaskProposal,
  type QBrainChatCursor,
  type RejectedTask,
  type TaskProposalDecision,
  type TaskProposalDecisionResult,
  type TaskProposalDraft,
} from "./task-proposals.js";
import type { TaskSecretaryActivities } from "./temporal/activities.js";

export interface TaskSecretaryState {
  cursor: QBrainChatCursor;
  pending: PendingTaskProposal[];
  unsent: TaskProposalDraft[];
  rejected: RejectedTask[];
}

export interface TaskProposalDecisionInput {
  telegramMessageId: number;
  decision: TaskProposalDecision;
}

export function initialTaskSecretaryState(now: number): TaskSecretaryState {
  return {
    cursor: {
      updatedAfter: new Date(now).toISOString(),
      updatedAfterSlug: "",
      lastMessageIdByChat: {},
    },
    pending: [],
    unsent: [],
    rejected: [],
  };
}

export class TaskSecretary {
  private readonly deciding = new Set<number>();

  constructor(
    readonly state: TaskSecretaryState,
    private readonly activities: TaskSecretaryActivities,
    private readonly now: () => number,
    private readonly warn: (event: string) => void,
  ) {}

  async decide({
    telegramMessageId,
    decision,
  }: TaskProposalDecisionInput): Promise<TaskProposalDecisionResult> {
    const proposal = this.state.pending.find(
      pending => pending.telegramMessageId === telegramMessageId,
    );
    if (!proposal || this.deciding.has(telegramMessageId)) return { kind: "missing" };
    this.deciding.add(telegramMessageId);
    try {
      if (decision === "reject") {
        this.state.rejected.push({
          titleKey: taskTitleKey(proposal.title),
          rejectedAt: new Date(this.now()).toISOString(),
        });
        this.state.pending = this.state.pending.filter(pending => pending !== proposal);
        return { kind: "rejected" };
      }
      const issue = await this.activities.createPlanIssue(proposal);
      this.state.pending = this.state.pending.filter(pending => pending !== proposal);
      return { kind: "created", issue };
    } catch {
      this.warn("task_secretary_plan_issue_failed");
      return { kind: "failed" };
    } finally {
      this.deciding.delete(telegramMessageId);
    }
  }

  async scan(): Promise<void> {
    const rememberedSince = this.now() - REJECTED_TASK_MEMORY_MS;
    this.state.rejected = this.state.rejected.filter(
      rejected => Date.parse(rejected.rejectedAt) >= rememberedSince,
    );
    try {
      const result = await this.activities.scanChatsForTasks({
        cursor: this.state.cursor,
        knownTaskTitles: [...this.knownTitleKeys()],
      });
      this.state.cursor = result.cursor;
      this.queue(result.drafts);
    } catch {
      this.warn("task_secretary_scan_failed");
    }
    await this.deliverUnsent();
  }

  private knownTitleKeys(): Set<string> {
    return new Set([
      ...[...this.state.pending, ...this.state.unsent].map(task => taskTitleKey(task.title)),
      ...this.state.rejected.map(rejected => rejected.titleKey),
    ]);
  }

  private queue(drafts: readonly TaskProposalDraft[]): void {
    const known = this.knownTitleKeys();
    for (const draft of drafts) {
      const key = taskTitleKey(draft.title);
      if (known.has(key)) continue;
      known.add(key);
      this.state.unsent.push(draft);
    }
  }

  private async deliverUnsent(): Promise<void> {
    for (const draft of [...this.state.unsent]) {
      try {
        const telegramMessageId = await this.activities.sendTaskProposalCard(draft);
        this.state.unsent = this.state.unsent.filter(unsent => unsent !== draft);
        this.state.pending.push({ ...draft, telegramMessageId });
      } catch {
        this.warn("task_secretary_card_delivery_failed");
      }
    }
  }
}

import {
  allHandlersFinished,
  condition,
  continueAsNew,
  defineQuery,
  defineUpdate,
  proxyActivities,
  setHandler,
  sleep,
} from "@temporalio/workflow";

import {
  REJECTED_TASK_MEMORY_MS,
  taskTitleKey,
  type PendingTaskProposal,
  type QBrainChatCursor,
  type RejectedTask,
  type TaskProposalDecision,
  type TaskProposalDecisionResult,
} from "../task-proposals.js";
import type { TaskSecretaryActivities } from "./activities.js";

interface TaskSecretaryState {
  cursor: QBrainChatCursor;
  pending: PendingTaskProposal[];
  rejected: RejectedTask[];
}

export interface TaskSecretaryWorkflowInput {
  scanIntervalMs: number;
  state?: TaskSecretaryState;
}

export interface TaskProposalDecisionInput {
  telegramMessageId: number;
  decision: TaskProposalDecision;
}

export const decideTaskProposalUpdate = defineUpdate<
  TaskProposalDecisionResult,
  [TaskProposalDecisionInput]
>("decideTaskProposal");

const taskSecretaryStateQuery =
  defineQuery<TaskSecretaryState>("taskSecretaryState");

const SCANS_PER_RUN = 48;

const scanning = proxyActivities<TaskSecretaryActivities>({
  startToCloseTimeout: "30 minutes",
  retry: { maximumAttempts: 3 },
});
const delivery = proxyActivities<TaskSecretaryActivities>({
  startToCloseTimeout: "1 minute",
  retry: { maximumAttempts: 3 },
});

export async function taskSecretaryWorkflow(
  input: TaskSecretaryWorkflowInput,
): Promise<void> {
  const state: TaskSecretaryState = input.state ?? {
    cursor: {
      updatedAfter: new Date().toISOString(),
      updatedAfterSlug: "",
      lastMessageIdByChat: {},
    },
    pending: [],
    rejected: [],
  };
  const deciding = new Set<number>();

  setHandler(taskSecretaryStateQuery, () => state);
  setHandler(
    decideTaskProposalUpdate,
    async ({ telegramMessageId, decision }) => {
      const proposal = state.pending.find(
        pending => pending.telegramMessageId === telegramMessageId,
      );
      if (!proposal || deciding.has(telegramMessageId)) {
        return { kind: "missing" };
      }
      deciding.add(telegramMessageId);
      try {
        const result: TaskProposalDecisionResult =
          decision === "approve"
            ? { kind: "created", issue: await delivery.createPlanIssue(proposal) }
            : { kind: "rejected" };
        if (decision === "reject") {
          state.rejected.push({
            titleKey: taskTitleKey(proposal.title),
            rejectedAt: new Date().toISOString(),
          });
        }
        state.pending = state.pending.filter(pending => pending !== proposal);
        return result;
      } catch {
        return { kind: "failed" };
      } finally {
        deciding.delete(telegramMessageId);
      }
    },
  );

  for (let scan = 0; scan < SCANS_PER_RUN; scan += 1) {
    const rejectedSince = Date.now() - REJECTED_TASK_MEMORY_MS;
    state.rejected = state.rejected.filter(
      rejected => Date.parse(rejected.rejectedAt) >= rejectedSince,
    );
    const pendingKeys = state.pending.map(pending => taskTitleKey(pending.title));
    const scanResult = await scanning.scanChatsForTasks({
      cursor: state.cursor,
      knownTaskTitles: [
        ...state.pending.map(pending => pending.title),
        ...state.rejected.map(rejected => rejected.titleKey),
      ],
    });
    state.cursor = scanResult.cursor;
    const known = new Set([
      ...pendingKeys,
      ...state.rejected.map(rejected => rejected.titleKey),
    ]);
    for (const draft of scanResult.drafts) {
      const key = taskTitleKey(draft.title);
      if (known.has(key)) continue;
      known.add(key);
      const telegramMessageId = await delivery.sendTaskProposalCard(draft);
      state.pending.push({ ...draft, telegramMessageId });
    }
    await sleep(input.scanIntervalMs);
  }
  await condition(allHandlersFinished);
  await continueAsNew<typeof taskSecretaryWorkflow>({
    scanIntervalMs: input.scanIntervalMs,
    state,
  });
}

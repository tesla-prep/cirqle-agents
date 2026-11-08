import {
  allHandlersFinished,
  condition,
  continueAsNew,
  defineQuery,
  defineUpdate,
  log,
  proxyActivities,
  setHandler,
  sleep,
} from "@temporalio/workflow";

import type { TaskProposalDecisionResult } from "../task-proposals.js";
import {
  TaskSecretary,
  initialTaskSecretaryState,
  restoreTaskSecretaryState,
  type JoinDecisionInput,
  type StoredTaskSecretaryState,
  type TaskProposalDecisionInput,
  type TaskSecretaryState,
} from "../task-secretary.js";
import type {
  JoinDecisionResult,
  JoinRequestResult,
  TelegramPerson,
} from "../team.js";
import type { TaskSecretaryActivities } from "./activities.js";

export interface TaskSecretaryWorkflowInput {
  scanIntervalMs: number;
  state?: StoredTaskSecretaryState;
}

export const decideTaskProposalUpdate = defineUpdate<
  TaskProposalDecisionResult,
  [TaskProposalDecisionInput]
>("decideTaskProposal");

export const requestJoinUpdate = defineUpdate<JoinRequestResult, [TelegramPerson]>(
  "requestJoin",
);

export const decideJoinUpdate = defineUpdate<JoinDecisionResult, [JoinDecisionInput]>(
  "decideJoin",
);

export const teamMembersQuery = defineQuery<TelegramPerson[]>("teamMembers");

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
  const secretary = new TaskSecretary(
    input.state
      ? restoreTaskSecretaryState(input.state, Date.now())
      : initialTaskSecretaryState(Date.now()),
    {
      scanChatsForTasks: scanning.scanChatsForTasks,
      sendTaskProposalCard: delivery.sendTaskProposalCard,
      createPlanIssue: delivery.createPlanIssue,
      sendJoinRequest: delivery.sendJoinRequest,
      closeTaskProposalCard: delivery.closeTaskProposalCard,
      sendWeeklySummary: delivery.sendWeeklySummary,
    },
    event => log.warn(event),
  );
  setHandler(taskSecretaryStateQuery, () => secretary.state);
  setHandler(teamMembersQuery, () => secretary.members());
  setHandler(decideTaskProposalUpdate, async decision => await secretary.decide(decision));
  setHandler(requestJoinUpdate, async person => await secretary.requestJoin(person));
  setHandler(decideJoinUpdate, decision => secretary.decideJoin(decision));

  for (let scan = 0; scan < SCANS_PER_RUN; scan += 1) {
    await secretary.scan();
    await sleep(input.scanIntervalMs);
  }
  await condition(allHandlersFinished);
  await continueAsNew<typeof taskSecretaryWorkflow>({
    scanIntervalMs: input.scanIntervalMs,
    state: secretary.state,
  });
}

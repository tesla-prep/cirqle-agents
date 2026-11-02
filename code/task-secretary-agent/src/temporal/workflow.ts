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
  type TaskProposalDecisionInput,
  type TaskSecretaryState,
} from "../task-secretary.js";
import type { TaskSecretaryActivities } from "./activities.js";

export interface TaskSecretaryWorkflowInput {
  scanIntervalMs: number;
  state?: TaskSecretaryState;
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
  const secretary = new TaskSecretary(
    input.state ?? initialTaskSecretaryState(Date.now()),
    {
      scanChatsForTasks: scanning.scanChatsForTasks,
      sendTaskProposalCard: delivery.sendTaskProposalCard,
      createPlanIssue: delivery.createPlanIssue,
    },
    () => Date.now(),
    event => log.warn(event),
  );
  setHandler(taskSecretaryStateQuery, () => secretary.state);
  setHandler(decideTaskProposalUpdate, async decision => await secretary.decide(decision));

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

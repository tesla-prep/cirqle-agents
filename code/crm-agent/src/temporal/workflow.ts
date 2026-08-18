import {
  allHandlersFinished,
  ApplicationFailure,
  condition,
  continueAsNew,
  defineQuery,
  defineUpdate,
  proxyActivities,
  setHandler,
  sleep,
} from "@temporalio/workflow";

import type { CrmRunResult } from "../runtime.js";
import {
  CRM_RECONCILIATION_STATE_QUERY,
  CRM_TELEGRAM_TURN_UPDATE,
  type CrmApprovedOutcomeWorkflowInput,
  type CrmConversationTurn,
  type CrmMcpConversationWorkflowInput,
  type CrmReconciliationWorkflowInput,
  type CrmReconciliationWorkflowState,
  type CrmTelegramConversationWorkflowInput,
  type CrmTelegramTurnInput,
  type CrmWorkflowActivities,
} from "./workflow-contracts.js";
import { calculateApprovalReadiness } from "../readiness.js";

const { processApprovedOutcome } = proxyActivities<
  Pick<CrmWorkflowActivities, "processApprovedOutcome">
>({
  startToCloseTimeout: "4 minutes",
  scheduleToCloseTimeout: "12 minutes",
  retry: {
    maximumAttempts: 3,
    initialInterval: "2 seconds",
    maximumInterval: "30 seconds",
  },
});

const { processTelegramTurn } = proxyActivities<
  Pick<CrmWorkflowActivities, "processTelegramTurn">
>({
  startToCloseTimeout: "4 minutes",
  scheduleToCloseTimeout: "5 minutes",
  retry: { maximumAttempts: 1 },
});

const { processMcpConversation } = proxyActivities<
  Pick<CrmWorkflowActivities, "processMcpConversation">
>({
  startToCloseTimeout: "4 minutes",
  scheduleToCloseTimeout: "5 minutes",
  retry: { maximumAttempts: 1 },
});

const { reconcileGBrain } = proxyActivities<
  Pick<CrmWorkflowActivities, "reconcileGBrain">
>({
  startToCloseTimeout: "4 minutes",
  scheduleToCloseTimeout: "12 minutes",
  retry: {
    maximumAttempts: 3,
    initialInterval: "2 seconds",
    maximumInterval: "30 seconds",
  },
});

const { buildProposalBatch } = proxyActivities<
  Pick<CrmWorkflowActivities, "buildProposalBatch">
>({
  startToCloseTimeout: "4 minutes",
  scheduleToCloseTimeout: "12 minutes",
  retry: {
    maximumAttempts: 3,
    initialInterval: "2 seconds",
    maximumInterval: "30 seconds",
  },
});

const reconciliationStateQuery =
  defineQuery<CrmReconciliationWorkflowState>(
    CRM_RECONCILIATION_STATE_QUERY,
  );
const MAX_SCANS_PER_WORKFLOW_RUN = 100;

const telegramTurnUpdate = defineUpdate<
  CrmRunResult,
  [CrmTelegramTurnInput]
>(CRM_TELEGRAM_TURN_UPDATE);

export async function crmApprovedOutcomeWorkflow(
  input: CrmApprovedOutcomeWorkflowInput,
) {
  return await processApprovedOutcome(input);
}

/**
 * One question, one run. The MCP caller already holds the conversation and
 * replays what matters, so there is no long-lived session to keep here.
 */
export async function crmMcpConversationWorkflow(
  input: CrmMcpConversationWorkflowInput,
): Promise<CrmRunResult> {
  return await processMcpConversation({
    ...input,
    outcomeId: `mcp-${input.clientId}-${input.requestId}`,
    producer: input.clientId,
  });
}

export async function crmReconciliationWorkflow(
  input: CrmReconciliationWorkflowInput,
): Promise<never> {
  let checkpoint =
    input.checkpoint ??
    new Date(Date.now() - input.intervalMs).toISOString();
  let sourceFingerprints = { ...input.sourceFingerprints };
  let completedScans = input.completedScans ?? 0;
  let failedScans = input.failedScans ?? 0;
  const reviewHistory = [...(input.reviewHistory ?? [])];
  const finalDecisions = [...(input.finalDecisions ?? [])];
  let lastBatch: CrmReconciliationWorkflowState["lastBatch"];
  let lastProposalBatch: CrmReconciliationWorkflowState["lastProposalBatch"];

  setHandler(reconciliationStateQuery, () => ({
    checkpoint,
    completedScans,
    failedScans,
    readiness: calculateApprovalReadiness(finalDecisions),
    ...(lastBatch ? { lastBatch } : {}),
    ...(lastProposalBatch ? { lastProposalBatch } : {}),
  }));

  for (let scansInRun = 0; ; scansInRun += 1) {
    const cutoff = new Date().toISOString();
    try {
      const batch = await reconcileGBrain({
        checkpoint,
        cutoff,
        sourceFingerprints,
      });
      const proposalBatch = await buildProposalBatch({
        reconciliation: batch,
        reviewHistory,
      });
      lastBatch = batch;
      lastProposalBatch = proposalBatch;
      sourceFingerprints = batch.sourceFingerprints;
      checkpoint = batch.cutoff;
      completedScans += 1;
    } catch {
      failedScans += 1;
    }

    await sleep(input.intervalMs);
    if (scansInRun + 1 >= MAX_SCANS_PER_WORKFLOW_RUN) {
      return await continueAsNew<typeof crmReconciliationWorkflow>({
        intervalMs: input.intervalMs,
        checkpoint,
        sourceFingerprints,
        completedScans,
        failedScans,
        reviewHistory,
        finalDecisions,
      });
    }
  }
}

export async function crmTelegramConversationWorkflow(
  input: CrmTelegramConversationWorkflowInput,
): Promise<void> {
  let outcomeId: string | undefined;
  let turns: CrmConversationTurn[] = [];
  let acceptedTurns = 0;
  let turnBarrier: Promise<void> = Promise.resolve();

  setHandler(
    telegramTurnUpdate,
    async (turn): Promise<CrmRunResult> => {
      acceptedTurns += 1;
      const precedingTurn = turnBarrier;
      let releaseTurn = (): void => undefined;
      turnBarrier = new Promise<void>((resolve) => {
        releaseTurn = resolve;
      });
      await precedingTurn;
      try {
        outcomeId ??= `telegram-${turn.chatId}-${turn.messageId}`;
        const result = await processTelegramTurn({
          ...turn,
          outcomeId,
          producer: `telegram-user-${turn.senderUserId}`,
          conversation: turns,
        });
        if (result.kind === "terminal") {
          outcomeId = undefined;
          turns = [];
        } else {
          turns = [
            ...turns,
            { role: "user", text: turn.text },
            { role: "assistant", text: result.message },
          ];
        }
        return result;
      } finally {
        releaseTurn();
      }
    },
    {
      validator: (turn) => {
        if (
          turn.chatId !== input.chatId ||
          !Number.isSafeInteger(turn.messageId) ||
          turn.messageId <= 0 ||
          !Number.isSafeInteger(turn.senderUserId) ||
          turn.senderUserId <= 0 ||
          turn.text.trim().length === 0
        ) {
          throw ApplicationFailure.nonRetryable(
            "CRM Telegram turn is invalid.",
            "crm_telegram_turn_rejected",
          );
        }
      },
    },
  );

  while (true) {
    const observedAcceptedTurns = acceptedTurns;
    const turnAccepted = await condition(
      () => acceptedTurns !== observedAcceptedTurns,
      input.idleTimeoutMs,
    );
    if (turnAccepted) continue;
    await condition(allHandlersFinished);
    if (acceptedTurns !== observedAcceptedTurns) continue;
    return;
  }
}

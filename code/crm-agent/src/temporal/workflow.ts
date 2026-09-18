import {
  allHandlersFinished,
  ApplicationFailure,
  condition,
  continueAsNew,
  defineQuery,
  defineUpdate,
  patched,
  proxyActivities,
  setHandler,
  sleep,
} from "@temporalio/workflow";

import type { CrmRunResult } from "../runtime.js";
import type {
  CrmProposal,
  CrmProposalBatch,
  ReviewPreference,
} from "../proposals.js";
import type { CrmReconciliationBatch } from "../reconciliation.js";
import {
  createCorrectedProposal,
  currentUnresolvedProposalIds,
  referencedProposalIds,
  type ReviewDecisionRecord,
  type ReviewUpdateResult,
} from "../review.js";
import {
  CRM_RECONCILIATION_STATE_QUERY,
  CRM_REVIEW_MESSAGE_UPDATE,
  CRM_TELEGRAM_TURN_UPDATE,
  type CrmApprovedOutcomeWorkflowInput,
  type CrmConversationTurn,
  type CrmMcpConversationWorkflowInput,
  type CrmPendingReconciliationDelta,
  type CrmReconciliationDeltaFailure,
  type CrmReconciliationWorkflowInput,
  type CrmReconciliationWorkflowState,
  type CrmTelegramConversationWorkflowInput,
  type CrmTelegramTurnInput,
  type TelegramReviewInput,
  type CrmWorkflowActivities,
} from "./workflow-contracts.js";
import { calculateApprovalReadiness } from "../readiness.js";
import type {
  ApprovedProposalAuthorization,
  CrmMutationOutcome,
} from "../mutation-gateway.js";
import type { PublishedProposalBatch } from "../telegram-review.js";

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

const { processTelegramTurn: processTelegramTurnLegacy } = proxyActivities<
  Pick<CrmWorkflowActivities, "processTelegramTurn">
>({
  startToCloseTimeout: "4 minutes",
  scheduleToCloseTimeout: "5 minutes",
  retry: { maximumAttempts: 1 },
});

const { processTelegramTurn: processTelegramTurnExtended } = proxyActivities<
  Pick<CrmWorkflowActivities, "processTelegramTurn">
>({
  startToCloseTimeout: "10 minutes",
  scheduleToCloseTimeout: "11 minutes",
  retry: { maximumAttempts: 1 },
});

const { processMcpConversation: processMcpConversationLegacy } = proxyActivities<
  Pick<CrmWorkflowActivities, "processMcpConversation">
>({
  startToCloseTimeout: "4 minutes",
  scheduleToCloseTimeout: "5 minutes",
  retry: { maximumAttempts: 1 },
});

const { processMcpConversation: processMcpConversationExtended } = proxyActivities<
  Pick<CrmWorkflowActivities, "processMcpConversation">
>({
  startToCloseTimeout: "10 minutes",
  scheduleToCloseTimeout: "11 minutes",
  retry: { maximumAttempts: 1 },
});

function createReconciliationActivityProxies(taskQueue?: string): Pick<
  CrmWorkflowActivities,
  "reconcileGBrain" | "buildProposalBatch" | "publishProposalBatch"
> {
  const taskQueueOption = taskQueue ? { taskQueue } : {};
  const { reconcileGBrain: reconcile } = proxyActivities<
    Pick<CrmWorkflowActivities, "reconcileGBrain">
  >({
    ...taskQueueOption,
    startToCloseTimeout: "4 minutes",
    scheduleToCloseTimeout: "12 minutes",
    retry: {
      maximumAttempts: 3,
      initialInterval: "2 seconds",
      maximumInterval: "30 seconds",
    },
  });
  const { buildProposalBatch: build } = proxyActivities<
    Pick<CrmWorkflowActivities, "buildProposalBatch">
  >({
    ...taskQueueOption,
    startToCloseTimeout: "4 minutes",
    scheduleToCloseTimeout: "12 minutes",
    retry: {
      maximumAttempts: 3,
      initialInterval: "2 seconds",
      maximumInterval: "30 seconds",
    },
  });
  const { publishProposalBatch: publish } = proxyActivities<
    Pick<CrmWorkflowActivities, "publishProposalBatch">
  >({
    ...taskQueueOption,
    startToCloseTimeout: "1 minute",
    scheduleToCloseTimeout: "2 minutes",
    retry: { maximumAttempts: 1 },
  });
  return {
    reconcileGBrain: reconcile,
    buildProposalBatch: build,
    publishProposalBatch: publish,
  };
}

const { reconcileGBrain, buildProposalBatch, publishProposalBatch } =
  createReconciliationActivityProxies();

const { interpretReviewMessage } = proxyActivities<
  Pick<CrmWorkflowActivities, "interpretReviewMessage">
>({
  startToCloseTimeout: "2 minutes",
  scheduleToCloseTimeout: "3 minutes",
  retry: { maximumAttempts: 1 },
});

const { applyCrmMutation } = proxyActivities<
  Pick<CrmWorkflowActivities, "applyCrmMutation">
>({
  startToCloseTimeout: "2 minutes",
  scheduleToCloseTimeout: "3 minutes",
  retry: { maximumAttempts: 1 },
});

const reconciliationStateQuery =
  defineQuery<CrmReconciliationWorkflowState>(
    CRM_RECONCILIATION_STATE_QUERY,
  );
const MAX_SCANS_PER_WORKFLOW_RUN = 100;
const CRM_REVIEW_FLOW_V2_PATCH = "crm-review-flow-v2";
const CRM_REVIEW_ROUTING_V3_PATCH = "crm-review-routing-v3";
const CRM_RECONCILIATION_ACTIVITY_QUEUE_PATCH =
  "crm-reconciliation-activity-queue-v1";
const CRM_DURABLE_RECONCILIATION_PATCH = "crm-durable-reconciliation-v1";
const DEFAULT_CRM_RECONCILIATION_TASK_QUEUE = "crm-reconciliation-v1";
const CRM_REVIEW_ALL_BATCHES_V4_PATCH = "crm-review-all-batches-v4";
const CRM_REVIEW_CURRENT_VERSION_V5_PATCH = "crm-review-current-version-v5";
const CRM_EXTENDED_MODEL_RUN_PATCH = "crm-extended-model-run-v1";
const MAX_RECENT_DELTA_FAILURES = 100;

type CrmBacklogProcessingEvent =
  | {
      kind: "processed";
      deltaId: string;
      proposalBatch: CrmProposalBatch;
      publication?: PublishedProposalBatch;
    }
  | {
      kind: "failed";
      deltaId: string;
      stage: CrmReconciliationDeltaFailure["stage"];
    };

function singletonReconciliationBatch(
  item: CrmPendingReconciliationDelta,
): CrmReconciliationBatch {
  return {
    batchId: `${item.reconciliationBatchId}:${item.delta.deltaId}`,
    checkpoint: item.checkpoint,
    cutoff: item.cutoff,
    outcome: "changes",
    deltas: [item.delta],
    deferredCandidates: [],
  };
}

const telegramTurnUpdate = defineUpdate<
  CrmRunResult,
  [CrmTelegramTurnInput]
>(CRM_TELEGRAM_TURN_UPDATE);
const reviewMessageUpdate = defineUpdate<
  ReviewUpdateResult,
  [TelegramReviewInput]
>(CRM_REVIEW_MESSAGE_UPDATE);

function preferenceFor(
  proposal: CrmProposal,
  decision: ReviewDecisionRecord,
  instruction: string | undefined,
): ReviewPreference | undefined {
  if (!instruction?.trim()) return undefined;
  return {
    decisionId: decision.decisionId,
    proposalKind: proposal.operation.kind,
    instruction: instruction.trim(),
    sourceType: proposal.sourceType,
    matchingPattern: proposal.matchingPattern,
    ...(proposal.operation.kind === "set_property"
      ? { crmField: proposal.operation.propertyName }
      : {}),
  };
}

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
  const processMcpConversation = patched(CRM_EXTENDED_MODEL_RUN_PATCH)
    ? processMcpConversationExtended
    : processMcpConversationLegacy;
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
  let completedScans = input.completedScans ?? 0;
  let failedScans = input.failedScans ?? 0;
  const reviewHistory = [...(input.reviewHistory ?? [])];
  const finalDecisions = [...(input.finalDecisions ?? [])];
  const proposals = [...(input.proposals ?? [])];
  const proposalMessageMappings = [
    ...(input.proposalMessageMappings ?? []),
  ];
  const reviewDecisions = [...(input.reviewDecisions ?? [])];
  const reviewConversation = [...(input.reviewConversation ?? [])];
  const mutationOutcomes = [...(input.mutationOutcomes ?? [])];
  const pendingDeltas = [...(input.pendingDeltas ?? [])];
  let processedDeltaCount = input.processedDeltaCount ?? 0;
  let failedDeltaCount = input.failedDeltaCount ?? 0;
  const recentDeltaFailures = (input.recentDeltaFailures ?? []).slice(
    -MAX_RECENT_DELTA_FAILURES,
  );
  let lastBatch: CrmReconciliationWorkflowState["lastBatch"];
  let lastProposalBatch: CrmReconciliationWorkflowState["lastProposalBatch"] =
    input.lastProposalBatch;

  const telegramMessageIdsForProposals = (
    proposalIds: readonly string[],
    chatId: number,
  ): number[] => {
    const requested = new Set(proposalIds);
    const latestMessageByProposal = new Map<string, number>();
    for (const mapping of proposalMessageMappings) {
      if ((mapping.telegramChatId ?? input.telegramChatId) !== chatId) continue;
      for (const proposalId of mapping.proposalIds) {
        if (requested.has(proposalId)) {
          latestMessageByProposal.set(
            proposalId,
            mapping.telegramMessageId,
          );
        }
      }
    }
    return [
      ...new Set(
        proposalIds.flatMap(proposalId => {
          const messageId = latestMessageByProposal.get(proposalId);
          return messageId === undefined ? [] : [messageId];
        }),
      ),
    ];
  };

  setHandler(reconciliationStateQuery, () => ({
    checkpoint,
    completedScans,
    failedScans,
    readiness: calculateApprovalReadiness(finalDecisions),
    proposalCount: proposals.length,
    reviewDecisionCount: reviewDecisions.length,
    mutationOutcomeCount: mutationOutcomes.length,
    recentMutationOutcomes: mutationOutcomes.slice(-100),
    pendingDeltaCount: pendingDeltas.length,
    processedDeltaCount,
    failedDeltaCount,
    recentDeltaFailures: [...recentDeltaFailures],
    ...(lastBatch ? { lastBatch } : {}),
    ...(lastProposalBatch ? { lastProposalBatch } : {}),
  }));

  setHandler(
    reviewMessageUpdate,
    async message => {
      const reviewFlowV2 = patched(CRM_REVIEW_FLOW_V2_PATCH);
      const reviewRoutingV3 = patched(CRM_REVIEW_ROUTING_V3_PATCH);
      const reviewAllBatchesV4 = patched(CRM_REVIEW_ALL_BATCHES_V4_PATCH);
      const reviewCurrentVersionV5 = patched(
        CRM_REVIEW_CURRENT_VERSION_V5_PATCH,
      );
      const existingDecisions = reviewDecisions.filter(
        decision =>
          decision.telegramChatId === message.chatId &&
          decision.telegramMessageId === message.messageId,
      );
      if (existingDecisions.length > 0) {
        const finalizedProposalIds = existingDecisions
          .filter(
            decision =>
              decision.decision === "approved" ||
              decision.decision === "rejected",
          )
          .map(decision => decision.proposalId);
        return {
          handled: true,
          message: "This review message was already recorded.",
          ...(finalizedProposalIds.length === 0
            ? {}
            : {
                finalizedTelegramMessageIds: telegramMessageIdsForProposals(
                  finalizedProposalIds,
                  message.chatId,
                ),
              }),
        };
      }
      if (proposals.length === 0 || !lastProposalBatch) {
        return { handled: false };
      }
      const mappingsForChat = proposalMessageMappings.filter(
        mapping =>
          (mapping.telegramChatId ?? input.telegramChatId) === message.chatId,
      );
      const proposalIdsForChat = new Set(
        mappingsForChat.flatMap(mapping => mapping.proposalIds),
      );
      const referenced = referencedProposalIds({
        text: message.text,
        ...(message.replyToMessageId === undefined
          ? {}
          : { replyToMessageId: message.replyToMessageId }),
        mappings: mappingsForChat,
        proposals: proposals.filter(proposal =>
          proposalIdsForChat.has(proposal.proposalId),
        ),
      });
      if (
        (message.action === "approve" || message.action === "reject") &&
        referenced.length === 0
      ) {
        return {
          handled: true,
          message: "This proposal is no longer available for review.",
        };
      }
      if (
        reviewRoutingV3 &&
        message.action === undefined &&
        referenced.length === 0
      ) {
        return { handled: false };
      }
      const finallyDecided = new Set(
        finalDecisions.map(decision => decision.proposalId),
      );
      const allCurrentUnresolvedProposalIds = currentUnresolvedProposalIds({
        proposals,
        proposalIdsForChat,
        finallyDecidedProposalIds: finallyDecided,
      });
      const currentUnresolved = new Set(allCurrentUnresolvedProposalIds);
      const latestBatchProposalIds = lastProposalBatch.proposals
        .filter(
          proposal =>
            proposalIdsForChat.has(proposal.proposalId) &&
            !finallyDecided.has(proposal.proposalId),
        )
        .map(proposal => proposal.proposalId);
      const interpretation = message.action === undefined
        ? await interpretReviewMessage({
            message,
            referencedProposalIds: referenced,
            latestBatchProposalIds,
            proposals: proposals.filter(proposal =>
              new Set([...referenced, ...latestBatchProposalIds]).has(
                proposal.proposalId,
              ),
            ),
            conversation: reviewConversation.slice(-20),
          })
        : {
            intent: message.action,
            proposalIds: referenced,
            comment: null,
            corrections: [],
            explanation: null,
            clarificationQuestion: null,
          };
      if (interpretation.intent === "not_review") return { handled: false };
      if (interpretation.intent === "clarify") {
        const reply =
          interpretation.clarificationQuestion ??
          "Which proposal do you mean, and should it be approved, rejected, or corrected?";
        reviewConversation.push(
          { role: "user", text: message.text },
          { role: "assistant", text: reply },
        );
        return { handled: true, message: reply };
      }

      const batchIntent =
        interpretation.intent === "batch_approve" ||
        interpretation.intent === "batch_reject";
      const explanationIntent =
        reviewFlowV2 && interpretation.intent === "explain";
      const actionableReferenced = reviewFlowV2
        ? referenced.filter(
            proposalId =>
              !finallyDecided.has(proposalId) &&
              (!reviewCurrentVersionV5 || currentUnresolved.has(proposalId)),
          )
        : referenced;
      if (
        reviewFlowV2 &&
        !batchIntent &&
        !explanationIntent &&
        referenced.length > 0 &&
        actionableReferenced.length === 0
      ) {
        return {
          handled: true,
          message: reviewCurrentVersionV5
            ? "This proposal is already finalized or superseded."
            : "This proposal already has a final decision.",
          finalizedTelegramMessageIds: telegramMessageIdsForProposals(
            referenced,
            message.chatId,
          ),
        };
      }
      const directProposalIds = explanationIntent && referenced.length > 0
        ? referenced
        : actionableReferenced.length > 0
          ? actionableReferenced
          : latestBatchProposalIds;
      const allowedIds = new Set(
        batchIntent
          ? reviewAllBatchesV4
            ? allCurrentUnresolvedProposalIds
            : latestBatchProposalIds
          : directProposalIds,
      );
      let selectedIds = reviewFlowV2 && batchIntent
        ? [...allowedIds]
        : interpretation.proposalIds.filter(id => allowedIds.has(id));
      if (batchIntent && selectedIds.length === 0) {
        selectedIds = [...allowedIds];
      }
      if (!batchIntent && selectedIds.length === 0 && allowedIds.size === 1) {
        selectedIds = [...allowedIds];
      }
      if (
        !batchIntent &&
        referenced.length === 0 &&
        allowedIds.size > 1 &&
        selectedIds.length !== 1
      ) {
        const reply = "Please reply to one proposal or include its proposal ID.";
        reviewConversation.push(
          { role: "user", text: message.text },
          { role: "assistant", text: reply },
        );
        return { handled: true, message: reply };
      }
      const selected = selectedIds
        .map(id => proposals.find(proposal => proposal.proposalId === id))
        .filter((proposal): proposal is CrmProposal => proposal !== undefined);
      if (selected.length === 0) {
        return {
          handled: true,
          message: "No undecided proposal matched this review message.",
        };
      }

      const now = new Date().toISOString();
      const auditRecords: ReviewDecisionRecord[] = [];
      let finalizedProposalIds: string[] = [];
      const recordDecision = (
        proposal: CrmProposal,
        decision: ReviewDecisionRecord["decision"],
        comment: string | undefined,
      ): ReviewDecisionRecord => ({
        decisionId: `telegram:${message.chatId}:${message.messageId}:${proposal.proposalId}:${decision}`,
        proposalId: proposal.proposalId,
        lineageId: proposal.lineageId,
        proposalVersion: proposal.version,
        reviewerUserId: message.senderUserId,
        telegramChatId: message.chatId,
        telegramMessageId: message.messageId,
        ...(message.replyToMessageId === undefined
          ? {}
          : { replyToMessageId: message.replyToMessageId }),
        decision,
        ...(comment?.trim() ? { comment: comment.trim() } : {}),
        decidedAt: now,
      });

      const approveWithCorrection =
        interpretation.intent === "approve_with_correction";
      let decisionProposals = selected;
      if (approveWithCorrection) {
        const selectedProposalIds = new Set(
          selected.map(proposal => proposal.proposalId),
        );
        const corrections = interpretation.corrections.filter(correction =>
          selectedProposalIds.has(correction.proposalId)
        );
        if (
          corrections.length !== selected.length ||
          new Set(corrections.map(correction => correction.proposalId)).size !==
            selected.length
        ) {
          return {
            handled: true,
            message:
              "State the exact correction for every proposal you want to apply.",
          };
        }
        try {
          decisionProposals = selected.map(proposal =>
            createCorrectedProposal(
              proposal,
              corrections.find(
                correction => correction.proposalId === proposal.proposalId,
              )!,
              now,
            )
          );
        } catch {
          return {
            handled: true,
            message:
              "That correction cannot be applied to this proposal type. State the exact field change or target record.",
          };
        }
        if (
          decisionProposals.some(
            proposal => proposal.reviewStatus !== "pending",
          )
        ) {
          return {
            handled: true,
            message:
              "The correction still leaves an ambiguous or incomplete proposal.",
          };
        }
        for (const [index, proposal] of selected.entries()) {
          const corrected = decisionProposals[index]!;
          auditRecords.push(recordDecision(proposal, "corrected", undefined));
          for (const mapping of [...proposalMessageMappings]) {
            if (!mapping.proposalIds.includes(proposal.proposalId)) continue;
            proposalMessageMappings.push({
              ...mapping,
              proposalIds: [corrected.proposalId],
            });
          }
        }
        proposals.push(...decisionProposals);
      }

      let reply: string;
      if (
        interpretation.intent === "approve" ||
        interpretation.intent === "approve_with_correction" ||
        interpretation.intent === "batch_approve" ||
        interpretation.intent === "reject" ||
        interpretation.intent === "batch_reject"
      ) {
        const approved = interpretation.intent.includes("approve");
        const eligible = approved || !reviewFlowV2
          ? decisionProposals.filter(
              proposal => proposal.reviewStatus === "pending",
            )
          : decisionProposals;
        finalizedProposalIds = approveWithCorrection
          ? selected.map(proposal => proposal.proposalId)
          : eligible.map(proposal => proposal.proposalId);
        const applicationOutcomes: CrmMutationOutcome[] = [];
        const staleProposalVersions: CrmProposal[] = [];
        for (const proposal of eligible) {
          const record = recordDecision(
            proposal,
            approved ? "approved" : "rejected",
            reviewFlowV2 ? undefined : interpretation.comment ?? undefined,
          );
          auditRecords.push(record);
          finalDecisions.push({
            decisionId: record.decisionId,
            proposalId: proposal.proposalId,
            lineageId: proposal.lineageId,
            proposalVersion: proposal.version,
            scheduled: true,
            decision: approved ? "approved" : "rejected",
            decidedAt: now,
          });
          if (!reviewFlowV2) {
            const preference = preferenceFor(
              proposal,
              record,
              interpretation.comment ?? undefined,
            );
            if (preference) reviewHistory.push(preference);
          }
          if (approved) {
            const authorization: ApprovedProposalAuthorization = {
              kind: "approved_proposal",
              authorizationId: `scheduled:${proposal.proposalId}`,
              decisionId: record.decisionId,
              reviewerId: String(message.senderUserId),
              decidedAt: now,
              proposal,
            };
            let outcome = mutationOutcomes.find(
              candidate =>
                candidate.authorizationId === authorization.authorizationId,
            );
            if (!outcome) {
              try {
                outcome = await applyCrmMutation(authorization);
              } catch {
                outcome = {
                  authorizationId: authorization.authorizationId,
                  status: "unknown",
                  oldValues: {},
                  completedAt: now,
                };
              }
              mutationOutcomes.push(outcome);
            }
            applicationOutcomes.push(outcome);
            if (
              outcome.status === "stale" &&
              proposal.operation.kind === "set_property"
            ) {
              const version = proposal.version + 1;
              staleProposalVersions.push({
                ...proposal,
                proposalId: `${proposal.lineageId}_v${version}`,
                version,
                createdAt: now,
                operation: {
                  ...proposal.operation,
                  currentValue:
                    outcome.oldValues[proposal.operation.propertyName] ?? null,
                },
              });
            }
          }
        }
        if (staleProposalVersions.length > 0) {
          const staleLineages = new Set(
            staleProposalVersions.map(proposal => proposal.lineageId),
          );
          if (!reviewFlowV2) {
            for (let index = finalDecisions.length - 1; index >= 0; index -= 1) {
              const decision = finalDecisions[index];
              if (decision && staleLineages.has(decision.lineageId)) {
                finalDecisions.splice(index, 1);
              }
            }
          }
          const staleBatch = {
            proposalBatchId: `crm_stale_${message.chatId}_${message.messageId}`,
            reconciliationBatchId: lastProposalBatch.reconciliationBatchId,
            checkpoint: lastProposalBatch.checkpoint,
            cutoff: now,
            outcome: "proposals" as const,
            proposals: staleProposalVersions,
          };
          const publication = await publishProposalBatch(staleBatch);
          proposals.push(...staleProposalVersions);
          proposalMessageMappings.push(...publication.mappings);
          lastProposalBatch = staleBatch;
        }
        const blockedCount = approved
          ? decisionProposals.length - eligible.length
          : 0;
        const applied = applicationOutcomes.filter(
          outcome => outcome.status === "applied",
        ).length;
        const stale = applicationOutcomes.filter(
          outcome => outcome.status === "stale",
        ).length;
        const failed = applicationOutcomes.filter(
          outcome => outcome.status === "failed",
        ).length;
        const unknown = applicationOutcomes.filter(
          outcome => outcome.status === "unknown",
        ).length;
        const decisionLabel = approved
          ? approveWithCorrection
            ? "Approved with corrections"
            : "Approved"
          : "Rejected";
        reply = `${decisionLabel} ${eligible.length} proposal(s).${
          approved
            ? ` Applied: ${applied}; stale: ${stale}; failed: ${failed}; unknown: ${unknown}.`
            : ""
        }${
          blockedCount > 0
            ? ` ${blockedCount} ambiguous or incomplete proposal(s) still require resolution.`
            : ""
        }`;
      } else if (interpretation.intent === "correct") {
        const corrections = interpretation.corrections
          .map(correction => ({
            correction,
            proposal: selected.find(
              proposal => proposal.proposalId === correction.proposalId,
            ),
          }))
          .filter(
            (entry): entry is {
              correction: (typeof interpretation.corrections)[number];
              proposal: CrmProposal;
            } => entry.proposal !== undefined,
          );
        if (corrections.length === 0) {
          return {
            handled: true,
            message: "State the exact replacement value or target record for the proposal.",
          };
        }
        const corrected = corrections.map(({ proposal, correction }) =>
          createCorrectedProposal(proposal, correction, now),
        );
        const correctedLineages = new Set(
          corrected.map(proposal => proposal.lineageId),
        );
        if (!reviewFlowV2) {
          for (let index = finalDecisions.length - 1; index >= 0; index -= 1) {
            const decision = finalDecisions[index];
            if (decision && correctedLineages.has(decision.lineageId)) {
              finalDecisions.splice(index, 1);
            }
          }
        }
        const correctionBatch = {
          proposalBatchId: `crm_correction_${message.chatId}_${message.messageId}`,
          reconciliationBatchId: lastProposalBatch.reconciliationBatchId,
          checkpoint: lastProposalBatch.checkpoint,
          cutoff: now,
          outcome: "proposals" as const,
          proposals: corrected,
        };
        const publication = await publishProposalBatch(correctionBatch);
        proposals.push(...corrected);
        proposalMessageMappings.push(...publication.mappings);
        lastProposalBatch = correctionBatch;
        for (const { proposal, correction } of corrections) {
          const record = recordDecision(
            proposal,
            "corrected",
            reviewFlowV2 ? undefined : interpretation.comment ?? undefined,
          );
          auditRecords.push(record);
          if (!reviewFlowV2) {
            const instruction = correction.proposedValue !== null
              ? `Use corrected value: ${correction.proposedValue}`
              : correction.targetRecordId !== null
                ? `Use reviewer-selected target: ${correction.targetRecordId}`
                : `Use corrected properties: ${JSON.stringify(correction.propertyChanges)}`;
            const preference = preferenceFor(proposal, record, instruction);
            if (preference) reviewHistory.push(preference);
          }
        }
        reply = `Created ${corrected.length} corrected proposal version(s) for review.`;
      } else if (reviewFlowV2 && interpretation.intent === "explain") {
        reply =
          interpretation.explanation ??
          "The available proposal evidence does not answer that question.";
      } else if (reviewFlowV2) {
        reply =
          "Please approve, reject, provide an exact correction, or ask a question about the proposal.";
      } else {
        for (const proposal of selected) {
          const record = recordDecision(
            proposal,
            "commented",
            interpretation.comment ?? message.text,
          );
          auditRecords.push(record);
          const preference = preferenceFor(
            proposal,
            record,
            interpretation.comment ?? message.text,
          );
          if (preference) reviewHistory.push(preference);
        }
        reply = `Recorded a comment on ${selected.length} proposal(s).`;
      }
      reviewDecisions.push(...auditRecords);
      reviewConversation.push(
        { role: "user", text: message.text },
        { role: "assistant", text: reply },
      );
      if (reviewConversation.length > 20) {
        reviewConversation.splice(0, reviewConversation.length - 20);
      }
      const finalizedTelegramMessageIds = telegramMessageIdsForProposals(
        finalizedProposalIds,
        message.chatId,
      );
      return {
        handled: true,
        message: reply,
        ...(finalizedTelegramMessageIds.length === 0
          ? {}
          : { finalizedTelegramMessageIds }),
      };
    },
    {
      validator: message => {
        if (
          !Number.isSafeInteger(message.chatId) ||
          message.chatId === 0 ||
          !Number.isSafeInteger(message.messageId) ||
          message.messageId <= 0 ||
          !Number.isSafeInteger(message.senderUserId) ||
          message.senderUserId <= 0 ||
          (message.action !== undefined &&
            message.action !== "approve" &&
            message.action !== "reject" &&
            message.action !== "batch_approve" &&
            message.action !== "batch_reject") ||
          message.text.trim().length === 0
        ) {
          throw ApplicationFailure.nonRetryable(
            "CRM Telegram review message is invalid.",
            "crm_review_message_rejected",
          );
        }
      },
    },
  );

  let scansInRun = 0;
  for (;; scansInRun += 1) {
    if (patched(CRM_DURABLE_RECONCILIATION_PATCH)) break;
    const cutoff = new Date().toISOString();
    try {
      const reviewFlowV2 = patched(CRM_REVIEW_FLOW_V2_PATCH);
      const reconciliationActivities = patched(
        CRM_RECONCILIATION_ACTIVITY_QUEUE_PATCH,
      )
        ? createReconciliationActivityProxies(
            input.reconciliationTaskQueue ??
              DEFAULT_CRM_RECONCILIATION_TASK_QUEUE,
          )
        : { reconcileGBrain, buildProposalBatch, publishProposalBatch };
      const batch = await reconciliationActivities.reconcileGBrain({
        checkpoint,
        cutoff,
      });
      const proposalBatch = await reconciliationActivities.buildProposalBatch({
        reconciliation: batch,
        reviewHistory: reviewFlowV2 ? [] : reviewHistory,
      });
      const publication = proposalBatch.proposals.length > 0
        ? await reconciliationActivities.publishProposalBatch(proposalBatch)
        : undefined;
      lastBatch = batch;
      proposals.push(...proposalBatch.proposals);
      if (publication) {
        lastProposalBatch = proposalBatch;
        proposalMessageMappings.push(...publication.mappings);
      }
      checkpoint = batch.cutoff;
      completedScans += 1;
    } catch {
      failedScans += 1;
    }

    await sleep(input.intervalMs);
    if (scansInRun + 1 >= MAX_SCANS_PER_WORKFLOW_RUN) {
      await condition(allHandlersFinished);
      return await continueAsNew<typeof crmReconciliationWorkflow>({
        intervalMs: input.intervalMs,
        telegramChatId: input.telegramChatId,
        ...(input.reconciliationTaskQueue
          ? { reconciliationTaskQueue: input.reconciliationTaskQueue }
          : {}),
        checkpoint,
        completedScans,
        failedScans,
        reviewHistory: patched(CRM_REVIEW_FLOW_V2_PATCH) ? [] : reviewHistory,
        finalDecisions,
        proposals,
        proposalMessageMappings,
        reviewDecisions,
        reviewConversation,
        mutationOutcomes,
        ...(lastProposalBatch ? { lastProposalBatch } : {}),
      });
    }
  }

  const reconciliationActivities = patched(
    CRM_RECONCILIATION_ACTIVITY_QUEUE_PATCH,
  )
    ? createReconciliationActivityProxies(
        input.reconciliationTaskQueue ??
          DEFAULT_CRM_RECONCILIATION_TASK_QUEUE,
      )
    : { reconcileGBrain, buildProposalBatch, publishProposalBatch };
  const durableReviewFlowV2 = patched(CRM_REVIEW_FLOW_V2_PATCH);

  const processPendingDelta = async (
    item: CrmPendingReconciliationDelta,
  ): Promise<CrmBacklogProcessingEvent> => {
    let proposalBatch: CrmProposalBatch;
    try {
      proposalBatch = await reconciliationActivities.buildProposalBatch({
        reconciliation: singletonReconciliationBatch(item),
        reviewHistory: durableReviewFlowV2 ? [] : [...reviewHistory],
      });
    } catch {
      return {
        kind: "failed",
        deltaId: item.delta.deltaId,
        stage: "proposal_build",
      };
    }
    if (proposalBatch.proposals.length === 0) {
      return {
        kind: "processed",
        deltaId: item.delta.deltaId,
        proposalBatch,
      };
    }
    try {
      return {
        kind: "processed",
        deltaId: item.delta.deltaId,
        proposalBatch,
        publication:
          await reconciliationActivities.publishProposalBatch(proposalBatch),
      };
    } catch {
      return {
        kind: "failed",
        deltaId: item.delta.deltaId,
        stage: "publication",
      };
    }
  };

  const applyProcessingEvent = (event: CrmBacklogProcessingEvent): void => {
    const index = pendingDeltas.findIndex(
      item => item.delta.deltaId === event.deltaId,
    );
    const item = pendingDeltas[index];
    if (index < 0 || !item) {
      throw new Error("CRM reconciliation completed an unknown backlog item.");
    }
    pendingDeltas.splice(index, 1);
    if (event.kind === "failed") {
      failedDeltaCount += 1;
      recentDeltaFailures.push({
        deltaId: item.delta.deltaId,
        sourceId: item.delta.sourceId,
        slug: item.delta.slug,
        versionId: item.delta.versionId,
        stage: event.stage,
        failedAt: new Date().toISOString(),
      });
      if (recentDeltaFailures.length > MAX_RECENT_DELTA_FAILURES) {
        recentDeltaFailures.splice(
          0,
          recentDeltaFailures.length - MAX_RECENT_DELTA_FAILURES,
        );
      }
      return;
    }
    processedDeltaCount += 1;
    proposals.push(...event.proposalBatch.proposals);
    if (event.publication) {
      lastProposalBatch = event.proposalBatch;
      proposalMessageMappings.push(...event.publication.mappings);
    }
  };

  const scanAfterInterval = async (): Promise<{ kind: "scan_due" }> => {
    await sleep(input.intervalMs);
    return { kind: "scan_due" };
  };
  let scanTimer: Promise<{ kind: "scan_due" }> = Promise.resolve({
    kind: "scan_due",
  });
  let processing: Promise<CrmBacklogProcessingEvent> | undefined;

  for (;;) {
    if (!processing && pendingDeltas.length > 0) {
      processing = processPendingDelta(pendingDeltas[0]!);
    }
    const event = await Promise.race(
      processing ? [scanTimer, processing] : [scanTimer],
    );
    if (event.kind !== "scan_due") {
      processing = undefined;
      applyProcessingEvent(event);
      continue;
    }

    const cutoff = new Date().toISOString();
    try {
      const batch = await reconciliationActivities.reconcileGBrain({
        checkpoint,
        cutoff,
      });
      const knownDeltaIds = new Set(
        pendingDeltas.map(item => item.delta.deltaId),
      );
      for (const delta of batch.deltas) {
        if (knownDeltaIds.has(delta.deltaId)) continue;
        pendingDeltas.push({
          reconciliationBatchId: batch.batchId,
          checkpoint: batch.checkpoint,
          cutoff: batch.cutoff,
          delta,
        });
        knownDeltaIds.add(delta.deltaId);
      }
      lastBatch = batch;
      checkpoint = batch.cutoff;
      completedScans += 1;
    } catch {
      failedScans += 1;
    }
    scansInRun += 1;

    if (scansInRun >= MAX_SCANS_PER_WORKFLOW_RUN) {
      if (processing) {
        applyProcessingEvent(await processing);
      }
      await condition(allHandlersFinished);
      return await continueAsNew<typeof crmReconciliationWorkflow>({
        intervalMs: input.intervalMs,
        telegramChatId: input.telegramChatId,
        reconciliationTaskQueue:
          input.reconciliationTaskQueue ??
          DEFAULT_CRM_RECONCILIATION_TASK_QUEUE,
        checkpoint,
        completedScans,
        failedScans,
        reviewHistory: durableReviewFlowV2 ? [] : reviewHistory,
        finalDecisions,
        proposals,
        proposalMessageMappings,
        reviewDecisions,
        reviewConversation,
        mutationOutcomes,
        pendingDeltas,
        processedDeltaCount,
        failedDeltaCount,
        recentDeltaFailures,
        ...(lastProposalBatch ? { lastProposalBatch } : {}),
      });
    }
    scanTimer = scanAfterInterval();
  }
}

export async function crmTelegramConversationWorkflow(
  input: CrmTelegramConversationWorkflowInput,
): Promise<void> {
  const processTelegramTurn = patched(CRM_EXTENDED_MODEL_RUN_PATCH)
    ? processTelegramTurnExtended
    : processTelegramTurnLegacy;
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

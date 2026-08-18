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
import type { CrmProposal, ReviewPreference } from "../proposals.js";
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
  AuthorizedDirectRequestEnvelope,
  CrmMutationOutcome,
} from "../mutation-gateway.js";
import {
  requireDirectAuthorizationBinding,
  type DirectRequestExecutionResult,
  type DirectRequestInterpretationInput,
} from "../direct-request.js";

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

const { publishProposalBatch } = proxyActivities<
  Pick<CrmWorkflowActivities, "publishProposalBatch">
>({
  startToCloseTimeout: "1 minute",
  scheduleToCloseTimeout: "2 minutes",
  retry: { maximumAttempts: 1 },
});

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

const { interpretDirectRequest } = proxyActivities<
  Pick<CrmWorkflowActivities, "interpretDirectRequest">
>({
  startToCloseTimeout: "3 minutes",
  scheduleToCloseTimeout: "4 minutes",
  retry: { maximumAttempts: 1 },
});

const reconciliationStateQuery =
  defineQuery<CrmReconciliationWorkflowState>(
    CRM_RECONCILIATION_STATE_QUERY,
  );
const MAX_SCANS_PER_WORKFLOW_RUN = 100;
const CRM_REVIEW_FLOW_V2_PATCH = "crm-review-flow-v2";
const CRM_REVIEW_ROUTING_V3_PATCH = "crm-review-routing-v3";
const CRM_REVIEW_ALL_BATCHES_V4_PATCH = "crm-review-all-batches-v4";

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

async function executeDirectRequest(
  input: DirectRequestInterpretationInput,
): Promise<DirectRequestExecutionResult> {
  const interpretation = await interpretDirectRequest(input);
  if (interpretation.intent === "not_mutation") {
    return { status: "not_direct" };
  }
  if (interpretation.intent === "clarification") {
    return {
      status: "clarification",
      message:
        interpretation.clarificationQuestion ??
        "Which CRM record and exact value should be changed?",
    };
  }
  let resolved: ReturnType<typeof requireDirectAuthorizationBinding>;
  try {
    resolved = requireDirectAuthorizationBinding(interpretation, input);
  } catch {
    return {
      status: "clarification",
      message: "Please state the exact CRM operation and values to apply.",
    };
  }
  const authorizedAt = new Date().toISOString();
  const authorization: AuthorizedDirectRequestEnvelope = {
    kind: "direct_request",
    authorizationId: `${input.channel}:${input.requesterId}:${input.requestId}`,
    source: {
      channel: input.channel,
      requesterId: input.requesterId,
      requestId: input.requestId,
    },
    statedOperation: resolved.statedOperation,
    statedValues: resolved.statedValues,
    authorizationBasis: resolved.authorizationBasis,
    authorizedAt,
    objectType: resolved.objectType,
    targetRecordId: resolved.targetRecordId,
    operation: resolved.operation,
  };
  let outcome: CrmMutationOutcome;
  try {
    outcome = await applyCrmMutation(authorization);
  } catch {
    outcome = {
      authorizationId: authorization.authorizationId,
      status: "unknown",
      oldValues: {},
      completedAt: authorizedAt,
    };
  }
  return {
    status: outcome.status,
    authorizationId: outcome.authorizationId,
    recordId: outcome.status === "applied" ? outcome.receipt.recordId : null,
    oldValues: outcome.oldValues,
    completedAt: outcome.completedAt,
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
  const direct = await executeDirectRequest({
    channel: "mcp",
    requesterId: input.clientId,
    requestId: input.requestId,
    text: input.question,
    conversation: input.conversation,
  });
  if (direct.status !== "not_direct") {
    return { kind: "direct", result: direct };
  }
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
  const proposals = [...(input.proposals ?? [])];
  const proposalMessageMappings = [
    ...(input.proposalMessageMappings ?? []),
  ];
  const reviewDecisions = [...(input.reviewDecisions ?? [])];
  const reviewConversation = [...(input.reviewConversation ?? [])];
  const mutationOutcomes = [...(input.mutationOutcomes ?? [])];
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
    ...(lastBatch ? { lastBatch } : {}),
    ...(lastProposalBatch ? { lastProposalBatch } : {}),
  }));

  setHandler(
    reviewMessageUpdate,
    async message => {
      const reviewFlowV2 = patched(CRM_REVIEW_FLOW_V2_PATCH);
      const reviewRoutingV3 = patched(CRM_REVIEW_ROUTING_V3_PATCH);
      const reviewAllBatchesV4 = patched(CRM_REVIEW_ALL_BATCHES_V4_PATCH);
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
        ? referenced.filter(proposalId => !finallyDecided.has(proposalId))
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
          message: "This proposal already has a final decision.",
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

      let reply: string;
      if (
        interpretation.intent === "approve" ||
        interpretation.intent === "batch_approve" ||
        interpretation.intent === "reject" ||
        interpretation.intent === "batch_reject"
      ) {
        const approved = interpretation.intent.includes("approve");
        const eligible = approved || !reviewFlowV2
          ? selected.filter(proposal => proposal.reviewStatus === "pending")
          : selected;
        finalizedProposalIds = eligible.map(proposal => proposal.proposalId);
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
        const blockedCount = approved ? selected.length - eligible.length : 0;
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
        reply = `${approved ? "Approved" : "Rejected"} ${eligible.length} proposal(s).${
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
              : `Use reviewer-selected target: ${correction.targetRecordId}`;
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

  for (let scansInRun = 0; ; scansInRun += 1) {
    const cutoff = new Date().toISOString();
    try {
      const reviewFlowV2 = patched(CRM_REVIEW_FLOW_V2_PATCH);
      const batch = await reconcileGBrain({
        checkpoint,
        cutoff,
        sourceFingerprints,
      });
      const proposalBatch = await buildProposalBatch({
        reconciliation: batch,
        reviewHistory: reviewFlowV2 ? [] : reviewHistory,
      });
      const publication = proposalBatch.proposals.length > 0
        ? await publishProposalBatch(proposalBatch)
        : undefined;
      lastBatch = batch;
      proposals.push(...proposalBatch.proposals);
      if (publication) {
        lastProposalBatch = proposalBatch;
        proposalMessageMappings.push(...publication.mappings);
      }
      sourceFingerprints = batch.sourceFingerprints;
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
        checkpoint,
        sourceFingerprints,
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
        const direct = await executeDirectRequest({
          channel: "telegram",
          requesterId: String(turn.senderUserId),
          requestId: `${turn.chatId}:${turn.messageId}`,
          text: turn.text,
          conversation: turns,
        });
        const result: CrmRunResult = direct.status === "not_direct"
          ? await processTelegramTurn({
              ...turn,
              outcomeId,
              producer: `telegram-user-${turn.senderUserId}`,
              conversation: turns,
            })
          : { kind: "direct", result: direct };
        if (
          result.kind === "terminal" ||
          (result.kind === "direct" &&
            result.result.status !== "clarification")
        ) {
          outcomeId = undefined;
          turns = [];
        } else {
          const assistantText =
            result.kind === "conversation"
              ? result.message
              : result.kind === "direct" &&
                  result.result.status === "clarification"
                ? result.result.message
                : "Please clarify the CRM request.";
          turns = [
            ...turns,
            { role: "user", text: turn.text },
            { role: "assistant", text: assistantText },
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

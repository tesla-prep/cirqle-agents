import {
  allHandlersFinished,
  condition,
  continueAsNew,
  defineQuery,
  defineUpdate,
  proxyActivities,
  setHandler,
} from "@temporalio/workflow";

import type {
  AutomationPermissionRecord,
  CustomerConversationEvent,
  CustomerRoutingStatusResult,
  DestinationConversationState,
  DestinationActivation,
  DestinationTurnPlan,
  DestinationTurnResult,
  InboundCustomerMessage,
  ProviderEffectReceipt,
  ProviderEffectIntent,
  PurposeAssessment,
  ReceptionRoutingDecision,
  RoutingHistoryEntry,
} from "../contracts.js";
import { initialDestinationConversationState } from "../contracts.js";
import {
  advanceConversationGeneration,
  applyOperatorTakeover,
  applyProviderAssignment,
  evaluateAutomationPermission,
  eventRequiresImmediateTakeover,
  initialHumanControlState,
} from "../human-control.js";
import {
  createAssignedOwnerActivation,
  createReceptionRoutingTransition,
  decideReceptionRoute,
  resolveAutomatedOwner,
} from "../reception-routing.js";
import {
  ADMIT_CUSTOMER_EVENT_UPDATE,
  CUSTOMER_CONVERSATION_STATE_QUERY,
  type CustomerConversationStateQuery,
  type CustomerConversationWorkflowInput,
  type CustomerEventAdmission,
  type CustomerFacingActivities,
  type PendingRecoveryNudge,
} from "./contracts.js";

const MAX_EVENTS_PER_RUN = 500;
const MAX_CARRIED_IDENTIFIERS = 2_000;

const {
  assessReceptionPurpose,
  getRespondRoutingHistory,
  getCustomerRoutingStatus,
  prepareReceptionAcknowledgement,
} = proxyActivities<
  Pick<
    CustomerFacingActivities,
    | "assessReceptionPurpose"
    | "getRespondRoutingHistory"
    | "getCustomerRoutingStatus"
    | "prepareReceptionAcknowledgement"
  >
>({
  startToCloseTimeout: "45 seconds",
  scheduleToCloseTimeout: "2 minutes",
  retry: {
    maximumAttempts: 2,
    initialInterval: "1 second",
    maximumInterval: "5 seconds",
  },
});

const {
  recordAutomationPermission,
  recordRoutingDecision,
  recordEffectIntent,
  recordEffectReceipt,
  recordDestinationActivation,
} = proxyActivities<
  Pick<
    CustomerFacingActivities,
    | "recordAutomationPermission"
    | "recordRoutingDecision"
    | "recordEffectIntent"
    | "recordEffectReceipt"
    | "recordDestinationActivation"
  >
>({
  startToCloseTimeout: "30 seconds",
  scheduleToCloseTimeout: "2 minutes",
  retry: {
    maximumAttempts: 3,
    initialInterval: "1 second",
    maximumInterval: "10 seconds",
  },
});

const { ensureRespondAssignment } = proxyActivities<
  Pick<CustomerFacingActivities, "ensureRespondAssignment">
>({
  startToCloseTimeout: "30 seconds",
  scheduleToCloseTimeout: "2 minutes",
  retry: {
    maximumAttempts: 3,
    initialInterval: "1 second",
    maximumInterval: "10 seconds",
  },
});

const { sendRespondAcknowledgement } = proxyActivities<
  Pick<CustomerFacingActivities, "sendRespondAcknowledgement">
>({
  startToCloseTimeout: "30 seconds",
  scheduleToCloseTimeout: "30 seconds",
  retry: { maximumAttempts: 1 },
});

const { prepareDestinationTurn, revalidateDestinationReply } = proxyActivities<
  Pick<
    CustomerFacingActivities,
    "prepareDestinationTurn" | "revalidateDestinationReply"
  >
>({
  startToCloseTimeout: "1 minute",
  scheduleToCloseTimeout: "3 minutes",
  retry: {
    maximumAttempts: 2,
    initialInterval: "1 second",
    maximumInterval: "5 seconds",
  },
});

const { sendAgentReply } = proxyActivities<
  Pick<CustomerFacingActivities, "sendAgentReply">
>({
  startToCloseTimeout: "30 seconds",
  scheduleToCloseTimeout: "30 seconds",
  retry: { maximumAttempts: 1 },
});

const { reconcileAgentReply } = proxyActivities<
  Pick<CustomerFacingActivities, "reconcileAgentReply">
>({
  startToCloseTimeout: "30 seconds",
  scheduleToCloseTimeout: "1 minute",
  retry: { maximumAttempts: 2, initialInterval: "1 second" },
});

const { ensureDestinationHandoff, recordConversationOutcome } = proxyActivities<
  Pick<
    CustomerFacingActivities,
    "ensureDestinationHandoff" | "recordConversationOutcome"
  >
>({
  startToCloseTimeout: "30 seconds",
  scheduleToCloseTimeout: "2 minutes",
  retry: {
    maximumAttempts: 3,
    initialInterval: "1 second",
    maximumInterval: "10 seconds",
  },
});

const { prepareRecoveryNudge } = proxyActivities<
  Pick<CustomerFacingActivities, "prepareRecoveryNudge">
>({
  startToCloseTimeout: "30 seconds",
  scheduleToCloseTimeout: "1 minute",
  retry: { maximumAttempts: 2, initialInterval: "1 second" },
});

const { reconcileRespondAcknowledgement } = proxyActivities<
  Pick<CustomerFacingActivities, "reconcileRespondAcknowledgement">
>({
  startToCloseTimeout: "30 seconds",
  scheduleToCloseTimeout: "1 minute",
  retry: { maximumAttempts: 2, initialInterval: "1 second" },
});

const admitEvent = defineUpdate<
  CustomerEventAdmission,
  [CustomerConversationEvent]
>(ADMIT_CUSTOMER_EVENT_UPDATE);
const stateQuery = defineQuery<CustomerConversationStateQuery>(
  CUSTOMER_CONVERSATION_STATE_QUERY,
);

function now(): string {
  return new Date(Date.now()).toISOString();
}

function fallbackAssessment(turn: InboundCustomerMessage): PurposeAssessment {
  return {
    explicitHumanRequest: false,
    explicitHumanEvidence: null,
    purposes: [
      {
        kind: "uncovered",
        evidence: {
          messageId: turn.sourceMessageId,
          excerpt: turn.text?.slice(0, 500) || "<non-text message>",
        },
      },
    ],
    confidence: "low",
  };
}

async function withFallback<T>(
  promise: Promise<T>,
  fallback: T,
): Promise<{ available: boolean; value: T }> {
  try {
    return { available: true, value: await promise };
  } catch {
    return { available: false, value: fallback };
  }
}

function suppressedAcknowledgementReceipt(
  decision: ReceptionRoutingDecision,
  recordedAt: string,
  guidelinesResourceVersion: string | null = null,
): ProviderEffectReceipt {
  return {
    receiptId: `receipt:${decision.decisionId}:acknowledgement`,
    decisionId: decision.decisionId,
    kind: "acknowledgement",
    status: "suppressed",
    providerReference: null,
    guidelinesResourceVersion,
    recordedAt,
  };
}

function unknownAcknowledgementReceipt(
  decision: ReceptionRoutingDecision,
  recordedAt: string,
  guidelinesResourceVersion: string,
): ProviderEffectReceipt {
  return {
    receiptId: `receipt:${decision.decisionId}:acknowledgement`,
    decisionId: decision.decisionId,
    kind: "acknowledgement",
    status: "unknown",
    providerReference: null,
    guidelinesResourceVersion,
    recordedAt,
  };
}

function effectIntent(
  decisionId: string,
  kind: ProviderEffectIntent["kind"],
  createdAt: string,
  guidelinesResourceVersion: string | null,
): ProviderEffectIntent {
  return {
    intentId: `intent:${decisionId}:${kind}`,
    decisionId,
    kind,
    guidelinesResourceVersion,
    createdAt,
  };
}

export async function customerConversationWorkflow(
  input: CustomerConversationWorkflowInput,
): Promise<never> {
  const queue: CustomerConversationEvent[] = [];
  const carry = input.carry;
  let humanControl = carry?.humanControl ?? initialHumanControlState;
  let takeoverBarrier = humanControl.humanControlled;
  let generation = carry?.generation ?? null;
  let automatedOwner = carry?.automatedOwner ?? null;
  const seenEventIds = new Set(carry?.seenEventIds ?? []);
  const processedTurnIds = new Set(carry?.processedTurnIds ?? []);
  const activationIds = new Set(carry?.activationIds ?? []);
  let processedEventCount = carry?.processedEventCount ?? 0;
  let lastRoutingDecision = carry?.lastRoutingDecision ?? null;
  let lastDestinationActivation = carry?.lastDestinationActivation ?? null;
  let destinationState: DestinationConversationState =
    carry?.destinationState ?? initialDestinationConversationState;
  let lastDestinationPlan: DestinationTurnPlan | null =
    carry?.lastDestinationPlan ?? null;
  let pendingRecoveryNudge: PendingRecoveryNudge | null =
    carry?.pendingRecoveryNudge ?? null;
  let lastFailure = carry?.lastFailure ?? null;

  setHandler(admitEvent, event => {
    if (event.contactId !== input.contactId) {
      return { accepted: false, duplicate: false };
    }
    if (seenEventIds.has(event.eventId)) {
      return { accepted: true, duplicate: true };
    }
    seenEventIds.add(event.eventId);
    if (eventRequiresImmediateTakeover(event)) {
      takeoverBarrier = true;
    }
    queue.push(event);
    return { accepted: true, duplicate: false };
  });

  setHandler(stateQuery, () => ({
    contactId: input.contactId,
    automatedOwner,
    conversationGenerationId: generation?.id ?? null,
    humanControlled: humanControl.humanControlled,
    humanAssigned: humanControl.humanAssigned,
    pendingEventCount: queue.length,
    processedTurnCount: processedTurnIds.size,
    lastRoutingDecision,
    lastDestinationActivation,
    lastDestinationPlan,
    lastFailure,
  }));

  const persistHumanControl = async (
    event: CustomerConversationEvent,
    allowed: boolean,
    reason: AutomationPermissionRecord["reason"],
  ): Promise<boolean> => {
    const conversationGenerationId =
      generation?.id ?? `generation:unbound:${event.contactId}`;
    try {
      await recordAutomationPermission({
        permissionId: `automation:${event.eventId}`,
        sourceEventId: event.eventId,
        contactId: event.contactId,
        conversationGenerationId,
        allowed,
        reason,
        evaluatedAt: event.occurredAt,
      });
      return true;
    } catch {
      lastFailure = "automation_permission_persistence";
      return false;
    }
  };

  const activateDestination = async (
    activation: DestinationActivation | null,
  ): Promise<boolean> => {
    if (!activation || takeoverBarrier) return false;
    try {
      await recordEffectIntent(
        effectIntent(
          activation.decisionId,
          "destination_activation",
          activation.createdAt,
          null,
        ),
      );
    } catch {
      lastFailure = "destination_activation_intent_persistence";
      automatedOwner = null;
      return false;
    }
    try {
      await recordDestinationActivation(activation);
      activationIds.add(activation.activationId);
      lastDestinationActivation = activation;
      if (takeoverBarrier) {
        lastFailure = "human_takeover_pending";
        automatedOwner = null;
        return false;
      }
      automatedOwner = activation.destination;
      return true;
    } catch {
      lastFailure = "destination_activation_persistence";
      automatedOwner = null;
      return false;
    }
  };

  const persistConversationOutcome = async (
    plan: DestinationTurnPlan,
  ): Promise<void> => {
    if (plan.crmOutcome == null) return;
    try {
      const result = await recordConversationOutcome(plan.crmOutcome);
      if (result === "review_required") {
        lastFailure = "crm_outcome_review_required";
      }
    } catch {
      lastFailure = "crm_outcome_persistence";
    }
  };

  const sendHandoffAcknowledgement = async (
    plan: Extract<DestinationTurnPlan, { status: "handoff" }>,
    activation: DestinationActivation,
  ): Promise<void> => {
    const acknowledgement = plan.acknowledgement;
    if (
      acknowledgement == null ||
      plan.contentSnapshotId == null ||
      takeoverBarrier
    ) {
      return;
    }
    let approved: boolean;
    try {
      approved = await revalidateDestinationReply({
        destination: plan.destination,
        reason: "identity_confirmation",
        conversationGenerationId: activation.conversationGenerationId,
        turn: activation.originalTurn,
        state: destinationState,
        text: acknowledgement.text,
        contentSnapshotId: plan.contentSnapshotId,
        guidelinesResourceVersion:
          acknowledgement.guidelinesResourceVersion,
        evaluatedAt: now(),
      });
    } catch {
      lastFailure = "handoff_acknowledgement_policy_unavailable";
      return;
    }
    if (!approved || takeoverBarrier) {
      lastFailure = takeoverBarrier
        ? "human_takeover_pending"
        : "handoff_acknowledgement_rejected";
      return;
    }
    const decisionId = `${plan.decisionId}:handoff-acknowledgement`;
    const recordedAt = now();
    try {
      await recordEffectIntent(
        effectIntent(
          decisionId,
          "agent_reply",
          recordedAt,
          acknowledgement.guidelinesResourceVersion,
        ),
      );
    } catch {
      lastFailure = "handoff_acknowledgement_intent_persistence";
      return;
    }
    let receipt: ProviderEffectReceipt;
    try {
      receipt = await sendAgentReply({
        decisionId,
        expectedOwner: plan.destination,
        turn: activation.originalTurn,
        text: acknowledgement.text,
        guidelinesResourceVersion:
          acknowledgement.guidelinesResourceVersion,
        recordedAt,
      });
    } catch {
      receipt = {
        receiptId: `receipt:${decisionId}:agent_reply`,
        decisionId,
        kind: "agent_reply",
        status: "unknown",
        providerReference: null,
        guidelinesResourceVersion:
          acknowledgement.guidelinesResourceVersion,
        recordedAt,
      };
    }
    if (receipt.status === "unknown") {
      try {
        receipt = await reconcileAgentReply({
          decisionId,
          turn: activation.originalTurn,
          text: acknowledgement.text,
          guidelinesResourceVersion:
            acknowledgement.guidelinesResourceVersion,
          recordedAt,
        });
      } catch {
        lastFailure = "handoff_acknowledgement_reconciliation_unavailable";
      }
    }
    try {
      await recordEffectReceipt(receipt);
      if (receipt.status !== "confirmed") {
        lastFailure = "handoff_acknowledgement_not_confirmed";
      }
    } catch {
      lastFailure = "handoff_acknowledgement_receipt_persistence";
    }
  };

  const processDestinationTurn = async (
    activation: DestinationActivation,
  ): Promise<boolean> => {
    if (takeoverBarrier) {
      lastFailure = "human_takeover_pending";
      automatedOwner = null;
      return false;
    }
    let result: DestinationTurnResult;
    try {
      result = await prepareDestinationTurn({
        destination: activation.destination,
        conversationGenerationId: activation.conversationGenerationId,
        turn: activation.originalTurn,
        state: destinationState,
        evaluatedAt: now(),
      });
    } catch {
      lastFailure = "destination_agent_unavailable";
      return false;
    }
    destinationState = result.state;
    lastDestinationPlan = result.plan;
    if (takeoverBarrier) {
      lastFailure = "human_takeover_pending";
      automatedOwner = null;
      return false;
    }
    if (result.plan.status === "suppressed") {
      lastFailure = result.plan.reason;
      return false;
    }
    if (result.plan.status === "handoff") {
      await sendHandoffAcknowledgement(result.plan, activation);
      try {
        await recordEffectIntent(
          effectIntent(
            result.plan.decisionId,
            "assignment",
            now(),
            result.plan.guidelinesResourceVersion,
          ),
        );
      } catch {
        lastFailure = "handoff_intent_persistence";
        return false;
      }
      let receipt: ProviderEffectReceipt;
      try {
        receipt = await ensureDestinationHandoff({
          decisionId: result.plan.decisionId,
          turn: activation.originalTurn,
          recordedAt: now(),
        });
        await recordEffectReceipt(receipt);
      } catch {
        lastFailure = "handoff_effect_unavailable";
        return false;
      }
      if (receipt.status !== "confirmed") {
        lastFailure = "handoff_effect_unknown";
        return false;
      }
      humanControl = applyProviderAssignment(
        humanControl,
        "human",
        receipt.recordedAt,
      );
      takeoverBarrier = true;
      automatedOwner = null;
      await persistConversationOutcome(result.plan);
      return true;
    }

    if (
      result.plan.contentSnapshotId == null ||
      result.plan.guidelinesResourceVersion == null
    ) {
      lastFailure = "destination_reply_contract_invalid";
      return false;
    }
    let replyStillApproved: boolean;
    try {
      replyStillApproved = await revalidateDestinationReply({
        destination: result.plan.destination,
        reason: result.plan.reason,
        conversationGenerationId: activation.conversationGenerationId,
        turn: activation.originalTurn,
        state: destinationState,
        text: result.plan.text,
        contentSnapshotId: result.plan.contentSnapshotId,
        guidelinesResourceVersion: result.plan.guidelinesResourceVersion,
        evaluatedAt: now(),
      });
    } catch {
      lastFailure = "destination_reply_policy_unavailable";
      return false;
    }
    if (!replyStillApproved || takeoverBarrier) {
      lastFailure = takeoverBarrier
        ? "human_takeover_pending"
        : "destination_reply_stale";
      return false;
    }
    const recordedAt = now();
    try {
      await recordEffectIntent(
        effectIntent(
          result.plan.decisionId,
          "agent_reply",
          recordedAt,
          result.plan.guidelinesResourceVersion,
        ),
      );
    } catch {
      lastFailure = "agent_reply_intent_persistence";
      return false;
    }
    if (takeoverBarrier) {
      lastFailure = "human_takeover_pending";
      automatedOwner = null;
      return false;
    }
    let receipt: ProviderEffectReceipt;
    try {
      receipt = await sendAgentReply({
        decisionId: result.plan.decisionId,
        expectedOwner: result.plan.destination,
        turn: activation.originalTurn,
        text: result.plan.text,
        guidelinesResourceVersion: result.plan.guidelinesResourceVersion!,
        recordedAt,
      });
    } catch {
      receipt = {
        receiptId: `receipt:${result.plan.decisionId}:agent_reply`,
        decisionId: result.plan.decisionId,
        kind: "agent_reply",
        status: "unknown",
        providerReference: null,
        guidelinesResourceVersion: result.plan.guidelinesResourceVersion,
        recordedAt,
      };
    }
    if (receipt.status === "unknown") {
      try {
        receipt = await reconcileAgentReply({
          decisionId: result.plan.decisionId,
          turn: activation.originalTurn,
          text: result.plan.text,
          guidelinesResourceVersion: result.plan.guidelinesResourceVersion!,
          recordedAt,
        });
      } catch {
        lastFailure = "agent_reply_reconciliation_unavailable";
      }
    }
    try {
      await recordEffectReceipt(receipt);
    } catch {
      lastFailure = "agent_reply_receipt_persistence";
      return false;
    }
    if (receipt.status !== "confirmed") {
      lastFailure =
        receipt.status === "suppressed"
          ? "human_takeover_pending"
          : "agent_reply_effect_unknown";
      if (receipt.status === "suppressed") automatedOwner = null;
      return false;
    }
    if (
      result.plan.destination === "sales" &&
      result.plan.recoveryNudge != null &&
      !destinationState.sales.recoveryNudgeSent
    ) {
      pendingRecoveryNudge = {
        decisionId: result.plan.decisionId,
        conversationGenerationId: activation.conversationGenerationId,
        turn: activation.originalTurn,
        dueAt: result.plan.recoveryNudge.dueAt,
        text: result.plan.recoveryNudge.text,
      };
    }
    await persistConversationOutcome(result.plan);
    return true;
  };

  const acknowledge = async (
    decision: ReceptionRoutingDecision,
    turn: InboundCustomerMessage,
  ): Promise<void> => {
    const recordedAt = now();
    let receipt = suppressedAcknowledgementReceipt(decision, recordedAt);
    if (takeoverBarrier) {
      try {
        await recordEffectReceipt(receipt);
      } catch {
        lastFailure = "acknowledgement_receipt_persistence";
      }
      return;
    }
    try {
      const prepared = await prepareReceptionAcknowledgement({
        turn,
        evaluatedAt: recordedAt,
      });
      if (prepared.status === "suppressed") {
        receipt = suppressedAcknowledgementReceipt(
          decision,
          recordedAt,
          prepared.guidelinesResourceVersion,
        );
      }
      if (prepared.status === "approved" && !takeoverBarrier) {
        let intentPersisted = true;
        try {
          await recordEffectIntent(
            effectIntent(
              decision.decisionId,
              "acknowledgement",
              recordedAt,
              prepared.guidelinesResourceVersion,
            ),
          );
        } catch {
          lastFailure = "acknowledgement_intent_persistence";
          intentPersisted = false;
        }
        if (intentPersisted) {
          receipt = unknownAcknowledgementReceipt(
            decision,
            recordedAt,
            prepared.guidelinesResourceVersion,
          );
          try {
            receipt = await sendRespondAcknowledgement({
              decisionId: decision.decisionId,
              turn,
              text: prepared.text,
              guidelinesResourceVersion: prepared.guidelinesResourceVersion,
              recordedAt,
            });
          } catch {
            lastFailure = "acknowledgement_effect_unknown";
          }
          if (receipt.status === "unknown") {
            try {
              receipt = await reconcileRespondAcknowledgement({
                decisionId: decision.decisionId,
                turn,
                text: prepared.text,
                guidelinesResourceVersion: prepared.guidelinesResourceVersion,
                recordedAt,
              });
            } catch {
              lastFailure = "acknowledgement_reconciliation_unavailable";
            }
          }
        }
      }
    } catch {
      lastFailure = "acknowledgement_policy_unavailable";
    }
    try {
      await recordEffectReceipt(receipt);
    } catch {
      lastFailure = "acknowledgement_receipt_persistence";
    }
  };

  const processReceptionTurn = async (
    turn: InboundCustomerMessage,
    conversationGenerationId: string,
  ): Promise<void> => {
    const [historyResult, statusResult] = await Promise.all([
      withFallback<readonly RoutingHistoryEntry[]>(
        getRespondRoutingHistory(turn),
        [],
      ),
      withFallback<CustomerRoutingStatusResult>(getCustomerRoutingStatus(turn), {
        status: "unavailable",
        sourceVersion: null,
      }),
    ]);
    const assessmentResult = await withFallback(
      assessReceptionPurpose({ turn, history: historyResult.value }),
      fallbackAssessment(turn),
    );
    if (!historyResult.available) lastFailure = "routing_history_unavailable";
    if (!assessmentResult.available) lastFailure = "reception_classifier_unavailable";
    if (!statusResult.available) lastFailure = "customer_routing_status_unavailable";
    const decision = decideReceptionRoute({
      turn,
      conversationGenerationId,
      assessment: assessmentResult.value,
      history: historyResult.value,
      customerStatus: statusResult.value,
      decidedAt: now(),
    });
    if (takeoverBarrier) {
      automatedOwner = null;
      lastFailure = "human_takeover_pending";
      return;
    }
    try {
      await recordRoutingDecision(decision);
      lastRoutingDecision = decision;
    } catch {
      lastFailure = "routing_decision_persistence";
      automatedOwner = null;
      return;
    }
    let assignmentReceipt: ProviderEffectReceipt;
    try {
      await recordEffectIntent(
        effectIntent(
          decision.decisionId,
          "assignment",
          decision.createdAt,
          null,
        ),
      );
    } catch {
      lastFailure = "assignment_intent_persistence";
      automatedOwner = null;
      return;
    }
    try {
      assignmentReceipt = await ensureRespondAssignment({ decision, turn });
      await recordEffectReceipt(assignmentReceipt);
    } catch {
      lastFailure = "assignment_effect_unavailable";
      automatedOwner = null;
      return;
    }
    if (assignmentReceipt.status !== "confirmed") {
      lastFailure = "assignment_effect_unknown";
      automatedOwner = null;
      return;
    }
    if (takeoverBarrier) {
      automatedOwner = null;
      lastFailure = "human_takeover_pending";
      return;
    }
    if (decision.destination === "human") {
      humanControl = applyProviderAssignment(
        humanControl,
        "human",
        decision.createdAt,
      );
      takeoverBarrier = true;
      automatedOwner = null;
      return;
    }
    const activation = createReceptionRoutingTransition({
      decision,
      assignmentReceipt,
      originalTurn: turn,
      activatedAt: now(),
      existingActivationIds: activationIds,
    });
    if (!activation || !(await activateDestination(activation))) return;
    if (!(await processDestinationTurn(activation))) {
      await acknowledge(decision, turn);
    }
  };

  const sendPendingRecoveryNudge = async (): Promise<void> => {
    const pending = pendingRecoveryNudge;
    pendingRecoveryNudge = null;
    if (
      pending == null ||
      takeoverBarrier ||
      automatedOwner !== "sales" ||
      generation?.id !== pending.conversationGenerationId ||
      destinationState.sales.recoveryNudgeSent
    ) {
      return;
    }
    const markAttempted = (): void => {
      destinationState = {
        ...destinationState,
        sales: { ...destinationState.sales, recoveryNudgeSent: true },
      };
    };
    let prepared;
    const evaluatedAt = now();
    try {
      prepared = await prepareRecoveryNudge({
        turn: pending.turn,
        text: pending.text,
        evaluatedAt,
      });
    } catch {
      markAttempted();
      lastFailure = "recovery_policy_unavailable";
      return;
    }
    if (prepared == null || takeoverBarrier) {
      markAttempted();
      lastFailure = takeoverBarrier
        ? "human_takeover_pending"
        : "recovery_policy_rejected";
      return;
    }
    const decisionId = `${pending.decisionId}:recovery`;
    try {
      await recordEffectIntent(
        effectIntent(
          decisionId,
          "agent_reply",
          evaluatedAt,
          prepared.guidelinesResourceVersion,
        ),
      );
    } catch {
      lastFailure = "recovery_intent_persistence";
      return;
    }
    let receipt: ProviderEffectReceipt;
    try {
      receipt = await sendAgentReply({
        decisionId,
        expectedOwner: "sales",
        turn: pending.turn,
        text: prepared.text,
        guidelinesResourceVersion: prepared.guidelinesResourceVersion,
        recordedAt: evaluatedAt,
      });
    } catch {
      receipt = {
        receiptId: `receipt:${decisionId}:agent_reply`,
        decisionId,
        kind: "agent_reply",
        status: "unknown",
        providerReference: null,
        guidelinesResourceVersion: prepared.guidelinesResourceVersion,
        recordedAt: evaluatedAt,
      };
    }
    if (receipt.status === "unknown") {
      try {
        receipt = await reconcileAgentReply({
          decisionId,
          turn: pending.turn,
          text: prepared.text,
          guidelinesResourceVersion: prepared.guidelinesResourceVersion,
          recordedAt: evaluatedAt,
        });
      } catch {
        lastFailure = "recovery_reconciliation_unavailable";
      }
    }
    try {
      await recordEffectReceipt(receipt);
      markAttempted();
      if (receipt.status !== "confirmed") {
        lastFailure = "recovery_effect_not_confirmed";
      }
    } catch {
      lastFailure = "recovery_receipt_persistence";
    }
  };

  const processEvent = async (event: CustomerConversationEvent): Promise<void> => {
    humanControl = applyProviderAssignment(
      humanControl,
      event.providerOwner,
      event.occurredAt,
    );
    if (event.kind === "assignment_changed") {
      automatedOwner = humanControl.humanControlled
        ? null
        : event.providerOwner === "sales" || event.providerOwner === "support"
          ? event.providerOwner
          : null;
      if (humanControl.humanControlled) {
        await persistHumanControl(
          event,
          false,
          humanControl.humanAssigned
            ? "human_assigned"
            : "operator_takeover_window",
        );
      }
      return;
    }
    if (event.kind === "operator_message") {
      humanControl = applyOperatorTakeover(humanControl, event.occurredAt);
      automatedOwner = null;
      await persistHumanControl(
        event,
        false,
        humanControl.humanAssigned
          ? "human_assigned"
          : "operator_takeover_window",
      );
      return;
    }
    if (processedTurnIds.has(event.turnId)) return;
    pendingRecoveryNudge = null;
    processedTurnIds.add(event.turnId);
    generation = advanceConversationGeneration(
      generation,
      event,
      event.policy.chatGenerationIdleMs,
    );
    const permission = evaluateAutomationPermission(
      humanControl,
      event.occurredAt,
      event.policy.humanTakeoverIdleMs,
    );
    humanControl = permission.state;
    if (
      permission.allowed &&
      !queue.some(eventRequiresImmediateTakeover)
    ) {
      takeoverBarrier = false;
    }
    if (
      !(await persistHumanControl(event, permission.allowed, permission.reason)) ||
      !permission.allowed
    ) {
      automatedOwner = null;
      return;
    }
    const owner = resolveAutomatedOwner(event.providerOwner, true);
    if (!owner) {
      automatedOwner = null;
      return;
    }
    if (owner === "reception" && !event.policy.receptionEnabled) {
      automatedOwner = null;
      lastFailure = "reception_rollout_disabled";
      return;
    }
    if (owner === "sales" || owner === "support") {
      const activation = createAssignedOwnerActivation({
        destination: owner,
        conversationGenerationId: generation.id,
        originalTurn: event,
        activatedAt: now(),
        existingActivationIds: activationIds,
      });
      if (activation && (await activateDestination(activation))) {
        await processDestinationTurn(activation);
      }
      return;
    }
    await processReceptionTurn(event, generation.id);
  };

  for (;;) {
    if (queue.length === 0 && pendingRecoveryNudge != null) {
      const dueInMs = Math.max(
        1,
        new Date(pendingRecoveryNudge.dueAt).getTime() - Date.now(),
      );
      const interrupted = await condition(
        () => queue.length > 0 || takeoverBarrier,
        dueInMs,
      );
      if (!interrupted) {
        await sendPendingRecoveryNudge();
      } else if (takeoverBarrier) {
        pendingRecoveryNudge = null;
      }
      if (queue.length === 0) continue;
    } else {
      await condition(() => queue.length > 0);
    }
    while (queue.length > 0) {
      const event = queue.shift();
      if (!event) break;
      await processEvent(event);
      processedEventCount += 1;
    }
    if (processedEventCount < MAX_EVENTS_PER_RUN) continue;
    await condition(allHandlersFinished);
    return await continueAsNew<typeof customerConversationWorkflow>({
      contactId: input.contactId,
      carry: {
        humanControl,
        generation,
        automatedOwner,
        seenEventIds: [...seenEventIds].slice(-MAX_CARRIED_IDENTIFIERS),
        processedTurnIds: [...processedTurnIds].slice(-MAX_CARRIED_IDENTIFIERS),
        activationIds: [...activationIds].slice(-MAX_CARRIED_IDENTIFIERS),
        processedEventCount: 0,
        lastRoutingDecision,
        lastDestinationActivation,
        destinationState,
        lastDestinationPlan,
        pendingRecoveryNudge,
        lastFailure,
      },
    });
  }
}

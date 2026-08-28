import {
  initialDestinationConversationState,
  providerEffectIntent,
  providerEffectReceipt,
  type AutomationPermissionRecord,
  type CustomerConversationEvent,
  type CustomerRoutingStatusResult,
  type DestinationActivation,
  type DestinationConversationState,
  type DestinationTurnPlan,
  type DestinationTurnResult,
  type InboundCustomerMessage,
  type ProviderEffectReceipt,
  type PurposeAssessment,
  type ReceptionRoutingDecision,
  type RoutingHistoryEntry,
} from "../contracts.js";
import {
  advanceConversationGeneration,
  applyOperatorTakeover,
  applyProviderAssignment,
  evaluateAutomationPermission,
  eventRequiresImmediateTakeover,
  initialHumanControlState,
  type ConversationGenerationState,
  type HumanControlState,
} from "../human-control.js";
import {
  createAssignedOwnerActivation,
  createReceptionRoutingTransition,
  decideReceptionRoute,
  resolveAutomatedOwner,
} from "../reception-routing.js";
import type {
  CustomerConversationStateQuery,
  CustomerConversationWorkflowCarry,
  CustomerFacingActivities,
  PendingRecoveryNudge,
} from "./contracts.js";

const MAX_CARRIED_IDENTIFIERS = 2_000;

function fallbackAssessment(turn: InboundCustomerMessage): PurposeAssessment {
  return {
    explicitHumanRequest: false,
    explicitHumanEvidence: null,
    purposes: [
      {
        kind: "uncovered",
        evidence: {
          messageId: turn.sourceMessageId,
          excerpt: turn.text.slice(0, 500),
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

/**
 * One customer's conversation: which owner may act, what has already been sent,
 * and what a failed effect means. It holds no Temporal API — the workflow owns
 * durability and this owns the decisions, so the decisions stay testable.
 */
export class CustomerConversation {
  private readonly queue: CustomerConversationEvent[] = [];
  private readonly seenEventIds: Set<string>;
  private readonly processedTurnIds: Set<string>;
  private readonly activationIds: Set<string>;
  private humanControl: HumanControlState;
  private takeoverBarrier: boolean;
  private generation: ConversationGenerationState | null;
  private automatedOwner: "sales" | "support" | null;
  private processedEvents: number;
  private lastRoutingDecision: ReceptionRoutingDecision | null;
  private lastDestinationActivation: DestinationActivation | null;
  private destinationState: DestinationConversationState;
  private lastDestinationPlan: DestinationTurnPlan | null;
  private pending: PendingRecoveryNudge | null;
  private latestCustomerTurn: InboundCustomerMessage | null;
  private lastFailure: string | null;

  constructor(
    private readonly activities: CustomerFacingActivities,
    private readonly now: () => string,
    private readonly contactId: number,
    carry?: CustomerConversationWorkflowCarry,
  ) {
    this.humanControl = carry?.humanControl ?? initialHumanControlState;
    this.takeoverBarrier = this.humanControl.humanControlled;
    this.generation = carry?.generation ?? null;
    this.automatedOwner = carry?.automatedOwner ?? null;
    this.seenEventIds = new Set(carry?.seenEventIds ?? []);
    this.processedTurnIds = new Set(carry?.processedTurnIds ?? []);
    this.activationIds = new Set(carry?.activationIds ?? []);
    this.processedEvents = carry?.processedEventCount ?? 0;
    this.lastRoutingDecision = carry?.lastRoutingDecision ?? null;
    this.lastDestinationActivation = carry?.lastDestinationActivation ?? null;
    const carriedDestinationState = carry?.destinationState;
    this.destinationState = carriedDestinationState == null
      ? initialDestinationConversationState
      : {
          ...carriedDestinationState,
          support: {
            ...carriedDestinationState.support,
            diagnosticQuestionsAsked:
              carriedDestinationState.support.diagnosticQuestionsAsked ?? [],
          },
        };
    this.lastDestinationPlan = carry?.lastDestinationPlan ?? null;
    this.pending = carry?.pendingRecoveryNudge ?? null;
    this.latestCustomerTurn = carry?.latestCustomerTurn ?? null;
    this.lastFailure = carry?.lastFailure ?? null;
  }

  admit(event: CustomerConversationEvent): void {
    if (this.seenEventIds.has(event.eventId)) return;
    this.seenEventIds.add(event.eventId);
    if (eventRequiresImmediateTakeover(event)) this.takeoverBarrier = true;
    this.queue.push(event);
  }

  hasPendingEvents(): boolean {
    return this.queue.length > 0;
  }

  barrierRaised(): boolean {
    return this.takeoverBarrier;
  }

  pendingRecoveryNudge(): PendingRecoveryNudge | null {
    return this.pending;
  }

  cancelRecoveryNudge(): void {
    this.pending = null;
  }

  processedEventCount(): number {
    return this.processedEvents;
  }

  state(): CustomerConversationStateQuery {
    return {
      contactId: this.contactId,
      automatedOwner: this.automatedOwner,
      conversationGenerationId: this.generation?.id ?? null,
      humanControlled: this.humanControl.humanControlled,
      humanAssigned: this.humanControl.humanAssigned,
      pendingEventCount: this.queue.length,
      processedTurnCount: this.processedTurnIds.size,
      lastRoutingDecision: this.lastRoutingDecision,
      lastDestinationActivation: this.lastDestinationActivation,
      lastDestinationPlan: this.lastDestinationPlan,
      lastFailure: this.lastFailure,
    };
  }

  carry(): CustomerConversationWorkflowCarry {
    return {
      humanControl: this.humanControl,
      generation: this.generation,
      automatedOwner: this.automatedOwner,
      seenEventIds: [...this.seenEventIds].slice(-MAX_CARRIED_IDENTIFIERS),
      processedTurnIds: [...this.processedTurnIds].slice(
        -MAX_CARRIED_IDENTIFIERS,
      ),
      activationIds: [...this.activationIds].slice(-MAX_CARRIED_IDENTIFIERS),
      processedEventCount: 0,
      lastRoutingDecision: this.lastRoutingDecision,
      lastDestinationActivation: this.lastDestinationActivation,
      destinationState: this.destinationState,
      lastDestinationPlan: this.lastDestinationPlan,
      pendingRecoveryNudge: this.pending,
      latestCustomerTurn: this.latestCustomerTurn,
      lastFailure: this.lastFailure,
    };
  }

  async drainQueue(): Promise<void> {
    while (this.queue.length > 0) {
      const event = this.queue.shift();
      if (!event) break;
      await this.processEvent(event);
      this.processedEvents += 1;
    }
  }

  private async processEvent(event: CustomerConversationEvent): Promise<void> {
    if (event.kind === "assignment_changed") {
      await this.processAssignmentChange(event);
      return;
    }
    this.humanControl = applyProviderAssignment(
      this.humanControl,
      event.providerOwner,
      event.occurredAt,
    );
    if (event.kind === "operator_message") {
      this.humanControl = applyOperatorTakeover(
        this.humanControl,
        event.occurredAt,
      );
      this.automatedOwner = null;
      await this.persistHumanControl(event, false, this.takeoverReason());
      return;
    }
    if (this.processedTurnIds.has(event.turnId)) return;
    this.latestCustomerTurn = event;
    this.pending = null;
    this.processedTurnIds.add(event.turnId);
    this.generation = advanceConversationGeneration(
      this.generation,
      event,
      event.policy.chatGenerationIdleMs,
    );
    const permission = evaluateAutomationPermission(
      this.humanControl,
      event.occurredAt,
      event.policy.humanTakeoverIdleMs,
    );
    this.humanControl = permission.state;
    if (
      permission.allowed &&
      !this.queue.some(eventRequiresImmediateTakeover)
    ) {
      this.takeoverBarrier = false;
    }
    if (
      !(await this.persistHumanControl(
        event,
        permission.allowed,
        permission.reason,
      )) ||
      !permission.allowed
    ) {
      this.automatedOwner = null;
      return;
    }
    const owner = resolveAutomatedOwner(event.providerOwner);
    if (!owner) {
      this.automatedOwner = null;
      return;
    }
    if (owner === "reception" && !event.policy.receptionEnabled) {
      this.automatedOwner = null;
      this.lastFailure = "reception_rollout_disabled";
      return;
    }
    if (owner === "sales" || owner === "support") {
      const activation = createAssignedOwnerActivation({
        destination: owner,
        conversationGenerationId: this.generation.id,
        originalTurn: event,
        activatedAt: this.now(),
        existingActivationIds: this.activationIds,
      });
      if (activation && (await this.activateDestination(activation))) {
        await this.processDestinationTurn(activation);
      }
      return;
    }
    await this.processReceptionTurn(event, this.generation.id);
  }

  private async processAssignmentChange(
    event: Extract<CustomerConversationEvent, { kind: "assignment_changed" }>,
  ): Promise<void> {
    let verifiedOwner: CustomerConversationEvent["providerOwner"];
    try {
      verifiedOwner = await this.activities.getCurrentProviderOwner(
        event.contactId,
      );
    } catch {
      this.lastFailure = "assignment_verification_unavailable";
      return;
    }
    if (verifiedOwner !== event.providerOwner) return;
    const previousOwner = this.automatedOwner;
    const wasHumanControlled = this.humanControl.humanControlled;
    const destination =
      event.providerOwner === "reception" ||
      event.providerOwner === "sales" ||
      event.providerOwner === "support"
        ? event.providerOwner
        : null;
    if (destination == null) {
      this.humanControl = applyProviderAssignment(
        this.humanControl,
        event.providerOwner,
        event.occurredAt,
      );
      this.automatedOwner = null;
      if (this.humanControl.humanControlled) {
        await this.persistHumanControl(event, false, this.takeoverReason());
      }
      return;
    }

    this.humanControl = initialHumanControlState;
    this.takeoverBarrier = false;
    this.automatedOwner = destination === "reception" ? null : destination;
    if (
      !(await this.persistHumanControl(event, true, "automation_available")) ||
      this.latestCustomerTurn == null ||
      (!wasHumanControlled &&
        destination !== "reception" &&
        previousOwner === destination)
    ) {
      return;
    }
    const generationId =
      this.generation?.id ?? `generation:${this.latestCustomerTurn.eventId}`;
    this.destinationState = {
      ...this.destinationState,
      support: {
        ...this.destinationState.support,
        deescalationLatched: false,
        deescalationGenerationId: generationId,
      },
    };
    const reroutedTurn: InboundCustomerMessage = {
      ...this.latestCustomerTurn,
      eventId: `${this.latestCustomerTurn.eventId}:reroute:${event.eventId}`,
      providerOwner: destination,
    };
    if (destination === "reception") {
      await this.processReceptionTurn(reroutedTurn, generationId);
      return;
    }
    const activation = createAssignedOwnerActivation({
      destination,
      conversationGenerationId: generationId,
      originalTurn: reroutedTurn,
      activatedAt: this.now(),
      existingActivationIds: this.activationIds,
    });
    if (activation && (await this.activateDestination(activation))) {
      await this.processDestinationTurn(activation);
    }
  }

  private takeoverReason(): AutomationPermissionRecord["reason"] {
    return this.humanControl.humanAssigned
      ? "human_assigned"
      : "operator_takeover_window";
  }

  private async persistHumanControl(
    event: CustomerConversationEvent,
    allowed: boolean,
    reason: AutomationPermissionRecord["reason"],
  ): Promise<boolean> {
    try {
      await this.activities.recordAutomationPermission({
        permissionId: `automation:${event.eventId}`,
        sourceEventId: event.eventId,
        contactId: event.contactId,
        conversationGenerationId:
          this.generation?.id ?? `generation:unbound:${event.contactId}`,
        allowed,
        reason,
        evaluatedAt: event.occurredAt,
      });
      return true;
    } catch {
      this.lastFailure = "automation_permission_persistence";
      return false;
    }
  }

  /**
   * Every customer-visible effect follows one path: record the intent, send it,
   * reconcile when the provider result is unknown, then record the receipt.
   * Callers decide only what a non-confirmed receipt means for them.
   */
  private async deliverEffect(command: {
    decisionId: string;
    kind: "acknowledgement" | "agent_reply";
    guidelinesResourceVersion: string;
    recordedAt: string;
    failurePrefix: string;
    send: () => Promise<ProviderEffectReceipt>;
    reconcile: () => Promise<ProviderEffectReceipt>;
  }): Promise<ProviderEffectReceipt | null> {
    try {
      await this.activities.recordEffectIntent(
        providerEffectIntent({
          decisionId: command.decisionId,
          kind: command.kind,
          guidelinesResourceVersion: command.guidelinesResourceVersion,
          createdAt: command.recordedAt,
        }),
      );
    } catch {
      this.lastFailure = `${command.failurePrefix}_intent_persistence`;
      return null;
    }
    let receipt: ProviderEffectReceipt;
    try {
      receipt = await command.send();
    } catch {
      receipt = providerEffectReceipt({
        decisionId: command.decisionId,
        kind: command.kind,
        status: "unknown",
        guidelinesResourceVersion: command.guidelinesResourceVersion,
        recordedAt: command.recordedAt,
      });
    }
    if (receipt.status === "unknown") {
      try {
        receipt = await command.reconcile();
      } catch {
        this.lastFailure = `${command.failurePrefix}_reconciliation_unavailable`;
      }
    }
    try {
      await this.activities.recordEffectReceipt(receipt);
    } catch {
      this.lastFailure = `${command.failurePrefix}_receipt_persistence`;
      return null;
    }
    return receipt;
  }

  private async activateDestination(
    activation: DestinationActivation | null,
  ): Promise<boolean> {
    if (!activation || this.takeoverBarrier) return false;
    try {
      await this.activities.recordEffectIntent(
        providerEffectIntent({
          decisionId: activation.decisionId,
          kind: "destination_activation",
          createdAt: activation.createdAt,
        }),
      );
    } catch {
      this.lastFailure = "destination_activation_intent_persistence";
      this.automatedOwner = null;
      return false;
    }
    try {
      await this.activities.recordDestinationActivation(activation);
      this.activationIds.add(activation.activationId);
      this.lastDestinationActivation = activation;
      if (this.takeoverBarrier) {
        this.lastFailure = "human_takeover_pending";
        this.automatedOwner = null;
        return false;
      }
      this.automatedOwner = activation.destination;
      return true;
    } catch {
      this.lastFailure = "destination_activation_persistence";
      this.automatedOwner = null;
      return false;
    }
  }

  private async persistConversationOutcome(
    plan: DestinationTurnPlan,
  ): Promise<void> {
    if (plan.crmOutcome == null) return;
    try {
      const result = await this.activities.recordConversationOutcome(
        plan.crmOutcome,
      );
      if (result === "review_required") {
        this.lastFailure = "crm_outcome_review_required";
      }
    } catch {
      this.lastFailure = "crm_outcome_persistence";
    }
  }

  private async processDestinationTurn(
    activation: DestinationActivation,
  ): Promise<boolean> {
    if (this.takeoverBarrier) {
      this.lastFailure = "human_takeover_pending";
      this.automatedOwner = null;
      return false;
    }
    let result: DestinationTurnResult;
    try {
      result = await this.activities.prepareDestinationTurn({
        destination: activation.destination,
        conversationGenerationId: activation.conversationGenerationId,
        turn: activation.originalTurn,
        state: this.destinationState,
        evaluatedAt: this.now(),
      });
    } catch {
      this.lastFailure = "destination_agent_unavailable";
      return false;
    }
    this.destinationState = result.state;
    this.lastDestinationPlan = result.plan;
    if (this.takeoverBarrier) {
      this.lastFailure = "human_takeover_pending";
      this.automatedOwner = null;
      return false;
    }
    if (result.plan.status === "suppressed") {
      this.lastFailure = result.plan.reason;
      return false;
    }
    if (result.plan.status === "handoff") {
      return await this.handOffToHuman(result.plan, activation);
    }
    const { contentSnapshotId, guidelinesResourceVersion } = result.plan;
    if (contentSnapshotId == null || guidelinesResourceVersion == null) {
      this.lastFailure = "destination_reply_contract_invalid";
      return false;
    }
    return await this.sendDestinationReply(result.plan, activation, {
      contentSnapshotId,
      guidelinesResourceVersion,
    });
  }

  private async handOffToHuman(
    plan: Extract<DestinationTurnPlan, { status: "handoff" }>,
    activation: DestinationActivation,
  ): Promise<boolean> {
    await this.acknowledge(plan.decisionId, activation.originalTurn);
    try {
      await this.activities.recordEffectIntent(
        providerEffectIntent({
          decisionId: plan.decisionId,
          kind: "assignment",
          guidelinesResourceVersion: plan.guidelinesResourceVersion,
          createdAt: this.now(),
        }),
      );
    } catch {
      this.lastFailure = "handoff_intent_persistence";
      return false;
    }
    let receipt: ProviderEffectReceipt;
    try {
      receipt = await this.activities.ensureDestinationHandoff({
        decisionId: plan.decisionId,
        turn: activation.originalTurn,
        recordedAt: this.now(),
      });
      await this.activities.recordEffectReceipt(receipt);
    } catch {
      this.lastFailure = "handoff_effect_unavailable";
      return false;
    }
    if (receipt.status !== "confirmed") {
      this.lastFailure = "handoff_effect_unknown";
      return false;
    }
    this.humanControl = applyProviderAssignment(
      this.humanControl,
      "human",
      receipt.recordedAt,
    );
    this.takeoverBarrier = true;
    this.automatedOwner = null;
    try {
      await this.activities.addInternalHandoffComment({
        contactId: activation.originalTurn.contactId,
        text: plan.handoffContext,
      });
    } catch {
      this.lastFailure = "handoff_comment_unavailable";
    }
    await this.persistConversationOutcome(plan);
    return true;
  }

  private async sendDestinationReply(
    plan: Extract<DestinationTurnPlan, { status: "reply" }>,
    activation: DestinationActivation,
    approvedContent: {
      contentSnapshotId: string;
      guidelinesResourceVersion: string;
    },
  ): Promise<boolean> {
    const { guidelinesResourceVersion } = approvedContent;
    let replyStillApproved: boolean;
    try {
      replyStillApproved = await this.activities.revalidateDestinationReply({
        destination: plan.destination,
        reason: plan.reason,
        conversationGenerationId: activation.conversationGenerationId,
        turn: activation.originalTurn,
        state: this.destinationState,
        text: plan.text,
        contentSnapshotId: approvedContent.contentSnapshotId,
        guidelinesResourceVersion,
        evaluatedAt: this.now(),
      });
    } catch {
      this.lastFailure = "destination_reply_policy_unavailable";
      return false;
    }
    if (!replyStillApproved || this.takeoverBarrier) {
      this.lastFailure = this.takeoverBarrier
        ? "human_takeover_pending"
        : "destination_reply_stale";
      return false;
    }
    const recordedAt = this.now();
    const command = {
      decisionId: plan.decisionId,
      turn: activation.originalTurn,
      text: plan.text,
      guidelinesResourceVersion,
      recordedAt,
    };
    const receipt = await this.deliverEffect({
      decisionId: plan.decisionId,
      kind: "agent_reply",
      guidelinesResourceVersion,
      recordedAt,
      failurePrefix: "agent_reply",
      // A takeover between approval and send is a suppression, not a failure:
      // the same shape the provider returns when it sees an operator reply.
      send: async () =>
        this.takeoverBarrier
          ? providerEffectReceipt({
              decisionId: plan.decisionId,
              kind: "agent_reply",
              status: "suppressed",
              guidelinesResourceVersion,
              recordedAt,
            })
          : await this.activities.sendAgentReply({
              ...command,
              expectedOwner: plan.destination,
            }),
      reconcile: async () => await this.activities.reconcileAgentReply(command),
    });
    if (receipt == null) return false;
    if (receipt.status !== "confirmed") {
      this.lastFailure =
        receipt.status === "suppressed"
          ? "human_takeover_pending"
          : "agent_reply_effect_unknown";
      if (receipt.status === "suppressed") this.automatedOwner = null;
      return false;
    }
    if (
      plan.destination === "sales" &&
      plan.recoveryNudge != null &&
      !this.destinationState.sales.recoveryNudgeSent
    ) {
      this.pending = {
        decisionId: plan.decisionId,
        conversationGenerationId: activation.conversationGenerationId,
        turn: activation.originalTurn,
        dueAt: plan.recoveryNudge.dueAt,
        text: plan.recoveryNudge.text,
      };
    }
    await this.persistConversationOutcome(plan);
    return true;
  }

  private async acknowledge(
    decisionId: string,
    turn: InboundCustomerMessage,
  ): Promise<void> {
    const recordedAt = this.now();
    const recordSuppressed = async (
      guidelinesResourceVersion: string | null,
    ): Promise<void> => {
      try {
        await this.activities.recordEffectReceipt(
          providerEffectReceipt({
            decisionId,
            kind: "acknowledgement",
            status: "suppressed",
            guidelinesResourceVersion,
            recordedAt,
          }),
        );
      } catch {
        this.lastFailure = "acknowledgement_receipt_persistence";
      }
    };
    if (this.takeoverBarrier) {
      await recordSuppressed(null);
      return;
    }
    const prepared = await this.activities
      .prepareReceptionAcknowledgement({ turn, evaluatedAt: recordedAt })
      .catch(() => null);
    if (prepared === null) {
      this.lastFailure = "acknowledgement_policy_unavailable";
      await recordSuppressed(null);
      return;
    }
    if (prepared.status === "suppressed") {
      await recordSuppressed(prepared.guidelinesResourceVersion);
      return;
    }
    if (this.takeoverBarrier) {
      await recordSuppressed(null);
      return;
    }
    const command = {
      decisionId,
      turn,
      text: prepared.text,
      guidelinesResourceVersion: prepared.guidelinesResourceVersion,
      recordedAt,
    };
    const receipt = await this.deliverEffect({
      decisionId,
      kind: "acknowledgement",
      guidelinesResourceVersion: prepared.guidelinesResourceVersion,
      recordedAt,
      failurePrefix: "acknowledgement",
      send: async () =>
        await this.activities.sendRespondAcknowledgement(command),
      reconcile: async () =>
        await this.activities.reconcileRespondAcknowledgement(command),
    });
    if (receipt != null && receipt.status !== "confirmed") {
      this.lastFailure = "acknowledgement_effect_unknown";
    }
  }

  private async processReceptionTurn(
    turn: InboundCustomerMessage,
    conversationGenerationId: string,
  ): Promise<void> {
    const [historyResult, statusResult] = await Promise.all([
      withFallback<readonly RoutingHistoryEntry[]>(
        this.activities.getRespondRoutingHistory(turn),
        [],
      ),
      withFallback<CustomerRoutingStatusResult>(
        this.activities.getCustomerRoutingStatus(turn),
        { status: "unavailable", sourceVersion: null },
      ),
    ]);
    const assessmentResult = await withFallback(
      this.activities.assessReceptionPurpose({
        turn,
        history: historyResult.value,
      }),
      fallbackAssessment(turn),
    );
    if (!historyResult.available) {
      this.lastFailure = "routing_history_unavailable";
    }
    if (!assessmentResult.available) {
      this.lastFailure = "reception_classifier_unavailable";
    }
    if (!statusResult.available) {
      this.lastFailure = "customer_routing_status_unavailable";
    }
    const decision = decideReceptionRoute({
      turn,
      conversationGenerationId,
      assessment: assessmentResult.value,
      history: historyResult.value,
      customerStatus: statusResult.value,
      decidedAt: this.now(),
    });
    if (this.takeoverBarrier) {
      this.automatedOwner = null;
      this.lastFailure = "human_takeover_pending";
      return;
    }
    try {
      await this.activities.recordRoutingDecision(decision);
      this.lastRoutingDecision = decision;
    } catch {
      this.lastFailure = "routing_decision_persistence";
      this.automatedOwner = null;
      return;
    }
    if (decision.destination === "human") {
      await this.acknowledge(decision.decisionId, turn);
    }
    let assignmentReceipt: ProviderEffectReceipt;
    try {
      await this.activities.recordEffectIntent(
        providerEffectIntent({
          decisionId: decision.decisionId,
          kind: "assignment",
          createdAt: decision.createdAt,
        }),
      );
    } catch {
      this.lastFailure = "assignment_intent_persistence";
      this.automatedOwner = null;
      return;
    }
    try {
      assignmentReceipt = await this.activities.ensureRespondAssignment({
        decision,
        turn,
      });
      await this.activities.recordEffectReceipt(assignmentReceipt);
    } catch {
      this.lastFailure = "assignment_effect_unavailable";
      this.automatedOwner = null;
      return;
    }
    if (assignmentReceipt.status !== "confirmed") {
      this.lastFailure = "assignment_effect_unknown";
      this.automatedOwner = null;
      return;
    }
    if (this.takeoverBarrier) {
      this.automatedOwner = null;
      this.lastFailure = "human_takeover_pending";
      return;
    }
    if (decision.destination === "human") {
      this.humanControl = applyProviderAssignment(
        this.humanControl,
        "human",
        decision.createdAt,
      );
      this.takeoverBarrier = true;
      this.automatedOwner = null;
      return;
    }
    const activation = createReceptionRoutingTransition({
      decision,
      assignmentReceipt,
      originalTurn: turn,
      activatedAt: this.now(),
      existingActivationIds: this.activationIds,
    });
    if (!activation || !(await this.activateDestination(activation))) return;
    if (!(await this.processDestinationTurn(activation))) {
      await this.acknowledge(decision.decisionId, turn);
    }
  }

  async sendPendingRecoveryNudge(): Promise<void> {
    const pending = this.pending;
    this.pending = null;
    if (
      pending == null ||
      this.takeoverBarrier ||
      this.automatedOwner !== "sales" ||
      this.generation?.id !== pending.conversationGenerationId ||
      this.destinationState.sales.recoveryNudgeSent
    ) {
      return;
    }
    const markAttempted = (): void => {
      this.destinationState = {
        ...this.destinationState,
        sales: { ...this.destinationState.sales, recoveryNudgeSent: true },
      };
    };
    const evaluatedAt = this.now();
    const prepared = await this.activities
      .prepareRecoveryNudge({
        turn: pending.turn,
        text: pending.text,
        evaluatedAt,
      })
      .catch(() => undefined);
    if (prepared === undefined) {
      markAttempted();
      this.lastFailure = "recovery_policy_unavailable";
      return;
    }
    if (prepared == null || this.takeoverBarrier) {
      markAttempted();
      this.lastFailure = this.takeoverBarrier
        ? "human_takeover_pending"
        : "recovery_policy_rejected";
      return;
    }
    const decisionId = `${pending.decisionId}:recovery`;
    const command = {
      decisionId,
      turn: pending.turn,
      text: prepared.text,
      guidelinesResourceVersion: prepared.guidelinesResourceVersion,
      recordedAt: evaluatedAt,
    };
    const receipt = await this.deliverEffect({
      decisionId,
      kind: "agent_reply",
      guidelinesResourceVersion: prepared.guidelinesResourceVersion,
      recordedAt: evaluatedAt,
      failurePrefix: "recovery",
      send: async () =>
        await this.activities.sendAgentReply({
          ...command,
          expectedOwner: "sales",
        }),
      reconcile: async () => await this.activities.reconcileAgentReply(command),
    });
    if (receipt == null) return;
    markAttempted();
    if (receipt.status !== "confirmed") {
      this.lastFailure = "recovery_effect_not_confirmed";
    }
  }
}

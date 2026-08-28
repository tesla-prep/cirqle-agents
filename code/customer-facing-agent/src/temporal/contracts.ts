import type {
  AutomationPermissionRecord,
  ConversationOutcome,
  CustomerRoutingStatusResult,
  CustomerFacingWorkflowState,
  DestinationConversationState,
  DestinationActivation,
  DestinationTurnResult,
  InboundCustomerMessage,
  ProviderEffectReceipt,
  ProviderEffectIntent,
  ProviderOwner,
  PurposeAssessment,
  ReceptionRoutingDecision,
  RoutingHistoryEntry,
} from "../contracts.js";
import type {
  ConversationGenerationState,
  HumanControlState,
} from "../human-control.js";

export const CUSTOMER_CONVERSATION_WORKFLOW =
  "customerConversationWorkflow";
export const ADMIT_CUSTOMER_EVENT_UPDATE = "admitCustomerEvent";
export const CUSTOMER_CONVERSATION_STATE_QUERY = "customerConversationState";

export type PendingRecoveryNudge = {
  decisionId: string;
  conversationGenerationId: string;
  turn: InboundCustomerMessage;
  dueAt: string;
  text: string;
};

export type CustomerConversationWorkflowCarry = {
  humanControl: HumanControlState;
  generation: ConversationGenerationState | null;
  automatedOwner: "sales" | "support" | null;
  seenEventIds: readonly string[];
  processedTurnIds: readonly string[];
  activationIds: readonly string[];
  processedEventCount: number;
  lastRoutingDecision: ReceptionRoutingDecision | null;
  lastDestinationActivation: DestinationActivation | null;
  destinationState: DestinationConversationState;
  lastDestinationPlan: DestinationTurnResult["plan"] | null;
  pendingRecoveryNudge: PendingRecoveryNudge | null;
  latestCustomerTurn: InboundCustomerMessage | null;
  lastFailure: string | null;
};

export type CustomerConversationWorkflowInput = {
  contactId: number;
  carry?: CustomerConversationWorkflowCarry;
};

type PreparedAcknowledgement =
  | {
      status: "approved";
      text: string;
      guidelinesResourceVersion: string;
    }
  | {
      status: "suppressed";
      guidelinesResourceVersion: string | null;
      violatedRuleIds: readonly string[];
    };

export interface CustomerFacingActivities {
  getRespondRoutingHistory(
    turn: InboundCustomerMessage,
  ): Promise<readonly RoutingHistoryEntry[]>;
  assessReceptionPurpose(input: {
    turn: InboundCustomerMessage;
    history: readonly RoutingHistoryEntry[];
  }): Promise<PurposeAssessment>;
  getCustomerRoutingStatus(
    turn: InboundCustomerMessage,
  ): Promise<CustomerRoutingStatusResult>;
  getCurrentProviderOwner(contactId: number): Promise<ProviderOwner>;
  recordAutomationPermission(record: AutomationPermissionRecord): Promise<void>;
  recordRoutingDecision(decision: ReceptionRoutingDecision): Promise<void>;
  recordEffectIntent(intent: ProviderEffectIntent): Promise<void>;
  ensureRespondAssignment(
    input: {
      decision: ReceptionRoutingDecision;
      turn: InboundCustomerMessage;
    },
  ): Promise<ProviderEffectReceipt>;
  prepareReceptionAcknowledgement(input: {
    turn: InboundCustomerMessage;
    evaluatedAt: string;
  }): Promise<PreparedAcknowledgement>;
  sendRespondAcknowledgement(input: {
    decisionId: string;
    turn: InboundCustomerMessage;
    text: string;
    guidelinesResourceVersion: string;
    recordedAt: string;
  }): Promise<ProviderEffectReceipt>;
  reconcileRespondAcknowledgement(input: {
    decisionId: string;
    turn: InboundCustomerMessage;
    text: string;
    guidelinesResourceVersion: string;
    recordedAt: string;
  }): Promise<ProviderEffectReceipt>;
  recordEffectReceipt(receipt: ProviderEffectReceipt): Promise<void>;
  recordDestinationActivation(activation: DestinationActivation): Promise<void>;
  prepareDestinationTurn(input: {
    destination: "sales" | "support";
    conversationGenerationId: string;
    turn: InboundCustomerMessage;
    state: DestinationConversationState;
    evaluatedAt: string;
  }): Promise<DestinationTurnResult>;
  revalidateDestinationReply(input: {
    destination: "sales" | "support";
    reason: Extract<DestinationTurnResult["plan"], { status: "reply" }>["reason"];
    conversationGenerationId: string;
    turn: InboundCustomerMessage;
    state: DestinationConversationState;
    text: string;
    contentSnapshotId: string;
    guidelinesResourceVersion: string;
    evaluatedAt: string;
  }): Promise<boolean>;
  sendAgentReply(input: {
    decisionId: string;
    expectedOwner: "sales" | "support";
    turn: InboundCustomerMessage;
    text: string;
    guidelinesResourceVersion: string;
    recordedAt: string;
  }): Promise<ProviderEffectReceipt>;
  reconcileAgentReply(input: {
    decisionId: string;
    turn: InboundCustomerMessage;
    text: string;
    guidelinesResourceVersion: string;
    recordedAt: string;
  }): Promise<ProviderEffectReceipt>;
  ensureDestinationHandoff(input: {
    decisionId: string;
    turn: InboundCustomerMessage;
    recordedAt: string;
  }): Promise<ProviderEffectReceipt>;
  addInternalHandoffComment(input: {
    contactId: number;
    text: string;
  }): Promise<void>;
  recordConversationOutcome(
    outcome: ConversationOutcome,
  ): Promise<"recorded" | "review_required">;
  prepareRecoveryNudge(input: {
    turn: InboundCustomerMessage;
    text: string;
    evaluatedAt: string;
  }): Promise<{
    text: string;
    guidelinesResourceVersion: string;
    contentSnapshotId: string;
  } | null>;
}

export type CustomerConversationStateQuery = CustomerFacingWorkflowState;

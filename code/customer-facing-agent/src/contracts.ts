import { z } from "zod";

export type CommunicationChannel =
  | "instagram"
  | "messenger"
  | "whatsapp"
  | "sms"
  | "email";

export type ProviderOwner =
  | "unassigned"
  | "reception"
  | "sales"
  | "support"
  | "human"
  | "unrecognized";

type ContactIdentifiers = {
  email: string | null;
  phone: string | null;
  crmIdentity: string | null;
};

export type EventPolicySnapshot = {
  chatGenerationIdleMs: number;
  humanTakeoverIdleMs: number;
  receptionEnabled: boolean;
  salesEnabled: boolean;
  supportEnabled: boolean;
};

type CustomerEventBase = {
  eventId: string;
  contactId: number;
  occurredAt: string;
  providerOwner: ProviderOwner;
  policy: EventPolicySnapshot;
};

export type InboundCustomerMessage = CustomerEventBase & {
  kind: "customer_message";
  turnId: string;
  sourceMessageId: string;
  providerChannelId: number;
  channel: CommunicationChannel;
  threadKey: string;
  contentType: string;
  /** Admission drops messages without text, so an admitted turn always has some. */
  text: string;
  customerUsedEmoji: boolean;
  emailReplyToMessageId: number | null;
  identifiers: ContactIdentifiers;
};

export type OperatorMessage = CustomerEventBase & {
  kind: "operator_message";
  sourceMessageId: string;
  operatorId: number;
};

export type AssignmentChanged = CustomerEventBase & {
  kind: "assignment_changed";
};

export type CustomerConversationEvent =
  | InboundCustomerMessage
  | OperatorMessage
  | AssignmentChanged;

export type RoutingHistoryEntry = {
  messageId: string;
  actor: "customer" | "operator" | "agent";
  text: string;
};

const routingEvidenceSchema = z
  .object({
    messageId: z.string().trim().min(1).max(200),
    excerpt: z.string().trim().min(1).max(500),
  })
  .strict();
type RoutingEvidence = z.infer<typeof routingEvidenceSchema>;

const purposeKindSchema = z.enum([
  "commercial",
  "current_service_support",
  "general",
  "uncovered",
]);
export type PurposeKind = z.infer<typeof purposeKindSchema>;

export const purposeAssessmentSchema = z
  .object({
    explicitHumanRequest: z.boolean(),
    explicitHumanEvidence: routingEvidenceSchema.nullable(),
    purposes: z
      .array(
        z
          .object({
            kind: purposeKindSchema,
            evidence: routingEvidenceSchema,
          })
          .strict(),
      )
      .min(1)
      .max(4),
    confidence: z.enum(["high", "medium", "low"]),
  })
  .strict();
export type PurposeAssessment = z.infer<typeof purposeAssessmentSchema>;

type CustomerRoutingStatus =
  | "enrolled"
  | "prospective"
  | "unknown"
  | "unavailable";

export type CustomerRoutingStatusResult = {
  status: CustomerRoutingStatus;
  sourceVersion: string | null;
};

export type ReceptionDestination = "sales" | "support" | "human";

export type ReceptionReason =
  | "explicit_human_request"
  | "multiple_destinations"
  | "uncertain_assessment"
  | "invalid_model_evidence"
  | "uncovered_purpose"
  | "enrolled_commercial_request"
  | "current_service_support"
  | "prospective_commercial_request";

export type ReceptionRoutingDecision = {
  decisionId: string;
  sourceEventId: string;
  turnId: string;
  contactId: number;
  conversationGenerationId: string;
  destination: ReceptionDestination;
  reason: ReceptionReason;
  customerStatus: CustomerRoutingStatus;
  customerStatusSourceVersion: string | null;
  purposes: readonly PurposeKind[];
  evidence: readonly RoutingEvidence[];
  createdAt: string;
};

type ProviderEffectStatus = "confirmed" | "unknown" | "suppressed";

export type ProviderEffectIntent = {
  intentId: string;
  decisionId: string;
  kind:
    | "assignment"
    | "acknowledgement"
    | "destination_activation"
    | "agent_reply";
  guidelinesResourceVersion: string | null;
  createdAt: string;
};

export type ProviderEffectReceipt = {
  receiptId: string;
  decisionId: string;
  kind: "assignment" | "acknowledgement" | "agent_reply";
  status: ProviderEffectStatus;
  providerReference: string | null;
  guidelinesResourceVersion: string | null;
  recordedAt: string;
};

/**
 * The one place provider effect identities are minted. Reconciliation matches a
 * replayed effect to its receipt by id, so every producer must agree on it.
 */
export function providerEffectIntent(input: {
  decisionId: string;
  kind: ProviderEffectIntent["kind"];
  guidelinesResourceVersion?: string | null;
  createdAt: string;
}): ProviderEffectIntent {
  return {
    intentId: `intent:${input.decisionId}:${input.kind}`,
    decisionId: input.decisionId,
    kind: input.kind,
    guidelinesResourceVersion: input.guidelinesResourceVersion ?? null,
    createdAt: input.createdAt,
  };
}

export function providerEffectReceipt(input: {
  decisionId: string;
  kind: ProviderEffectReceipt["kind"];
  status: ProviderEffectStatus;
  providerReference?: string | null;
  guidelinesResourceVersion?: string | null;
  recordedAt: string;
}): ProviderEffectReceipt {
  return {
    receiptId: `receipt:${input.decisionId}:${input.kind}`,
    decisionId: input.decisionId,
    kind: input.kind,
    status: input.status,
    providerReference: input.providerReference ?? null,
    guidelinesResourceVersion: input.guidelinesResourceVersion ?? null,
    recordedAt: input.recordedAt,
  };
}

export type DestinationActivation = {
  activationId: string;
  decisionId: string;
  destination: "sales" | "support";
  conversationGenerationId: string;
  createdAt: string;
  originalTurn: InboundCustomerMessage;
};

export type AutomationPermissionRecord = {
  permissionId: string;
  sourceEventId: string;
  contactId: number;
  conversationGenerationId: string;
  allowed: boolean;
  reason:
    | "automation_available"
    | "human_assigned"
    | "operator_takeover_window"
    | "human_takeover_expired";
  evaluatedAt: string;
};

type AgentContentNamespace = "sales" | "customer_support";

export type AgentContentSnapshot = {
  schemaVersion: "1";
  namespace: AgentContentNamespace;
  snapshotId: string;
  resolvedAt: string;
  versions: Array<{
    slot: string;
    versionId: string;
    versionNumber: number;
    contentHash: string;
    payload: unknown;
  }>;
};

export type CustomerRecordLookup =
  | {
      outcome: "matched";
      status: "enrolled" | "prospective" | "unknown";
      sourceVersion: string;
      record: {
        source: "hubspot";
        recordId: string;
        lifecycleStage: string | null;
        profile: Record<string, string>;
      };
    }
  | {
      outcome: "no_match" | "ambiguous" | "unavailable" | "failed";
      sourceVersion: string | null;
    };

type CustomerKnowledgeResult = {
  sourceId: string;
  contentHash: string;
  text: string;
  updatedAt: string | null;
};

export type CustomerKnowledgeSnapshot = {
  snapshotId: string;
  results: readonly CustomerKnowledgeResult[];
};

type CustomerIdentityBinding = {
  conversationGenerationId: string;
  providerContactReference: string;
  customerRecordId: string;
  sourceVersion: string;
  confirmedAt: string;
};

type SupportIdentityChallenge = {
  conversationGenerationId: string;
  customerRecordId: string | null;
  sourceVersion: string | null;
  pendingTurn: InboundCustomerMessage;
};

type SalesQualificationFact = {
  value: string;
  sourceMessageId: string;
  capturedAt: string;
};

export type DestinationConversationState = {
  sales: {
    conversationGenerationId: string | null;
    qualification: Readonly<Record<string, SalesQualificationFact>>;
    selectedGoalId: string | null;
    recoveryNudgeSent: boolean;
  };
  support: {
    identityBinding: CustomerIdentityBinding | null;
    identityChallenge: SupportIdentityChallenge | null;
    deescalationLatched: boolean;
    deescalationGenerationId: string | null;
    diagnosticQuestionsAsked: readonly string[];
  };
};

export const initialDestinationConversationState: DestinationConversationState = {
  sales: {
    conversationGenerationId: null,
    qualification: {},
    selectedGoalId: null,
    recoveryNudgeSent: false,
  },
  support: {
    identityBinding: null,
    identityChallenge: null,
    deescalationLatched: false,
    deescalationGenerationId: null,
    diagnosticQuestionsAsked: [],
  },
};

export type ConversationOutcome = {
  schemaVersion: "1";
  outcomeId: string;
  producer: "sales_agent" | "customer_support_agent";
  customer: {
    hubspotRecordId: string | null;
    email: string | null;
    phone: string | null;
  };
  properties: Readonly<Record<string, string>>;
  followUp: {
    ownerId: string;
    channel: string;
    dueAt: string;
  } | null;
};

type DestinationPlanBase = {
  decisionId: string;
  destination: "sales" | "support";
  contentSnapshotId: string | null;
  guidelinesResourceVersion: string | null;
  crmOutcome: ConversationOutcome | null;
  recoveryNudge: {
    dueAt: string;
    text: string;
  } | null;
};

export type DestinationTurnPlan =
  | (DestinationPlanBase & {
      status: "reply";
      text: string;
      reason: "grounded_answer" | "qualification_question" | "identity_confirmation";
    })
  | (DestinationPlanBase & {
      status: "handoff";
      handoffContext: string;
      reason:
        | "rollout_disabled"
        | "content_not_ready"
        | "explicit_human_request"
        | "callback_requested"
        | "ready_to_pay"
        | "objection"
        | "identity_unavailable"
        | "identity_ambiguous"
        | "commercial_or_account_action"
        | "grounding_failed"
        | "negative_or_uncertain_sentiment"
        | "policy_requires_human"
        | "capability_unavailable";
    })
  | (DestinationPlanBase & {
      status: "suppressed";
      reason: "human_takeover_pending" | "presentation_rejected";
    });

export type DestinationTurnResult = {
  plan: DestinationTurnPlan;
  state: DestinationConversationState;
};

export type CustomerFacingWorkflowState = {
  contactId: number;
  automatedOwner: "sales" | "support" | null;
  conversationGenerationId: string | null;
  humanControlled: boolean;
  humanAssigned: boolean;
  pendingEventCount: number;
  processedTurnCount: number;
  lastRoutingDecision: ReceptionRoutingDecision | null;
  lastDestinationActivation: DestinationActivation | null;
  lastDestinationPlan: DestinationTurnPlan | null;
  lastFailure: string | null;
};

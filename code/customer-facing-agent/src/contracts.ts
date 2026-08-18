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
  text: string | null;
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
  kind: "assignment" | "acknowledgement" | "destination_activation";
  guidelinesResourceVersion: string | null;
  createdAt: string;
};

export type ProviderEffectReceipt = {
  receiptId: string;
  decisionId: string;
  kind: "assignment" | "acknowledgement";
  status: ProviderEffectStatus;
  providerReference: string | null;
  guidelinesResourceVersion: string | null;
  recordedAt: string;
};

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
  lastFailure: string | null;
};

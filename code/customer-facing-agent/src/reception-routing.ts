import type {
  CustomerRoutingStatusResult,
  DestinationActivation,
  InboundCustomerMessage,
  ProviderEffectReceipt,
  ProviderOwner,
  PurposeAssessment,
  PurposeKind,
  RoutingHistoryEntry,
  ReceptionDestination,
  ReceptionReason,
  ReceptionRoutingDecision,
} from "./contracts.js";

type RoutingInput = {
  turn: InboundCustomerMessage;
  conversationGenerationId: string;
  assessment: PurposeAssessment;
  history: readonly RoutingHistoryEntry[];
  customerStatus: CustomerRoutingStatusResult;
  decidedAt: string;
};

function normalized(value: string): string {
  return value.toLocaleLowerCase().replace(/\s+/g, " ").trim();
}

function evidenceIsBound(
  assessment: PurposeAssessment,
  turn: InboundCustomerMessage,
  history: readonly RoutingHistoryEntry[],
): boolean {
  if (!turn.text) return false;
  const customerMessages = new Map<string, string>([
    [turn.sourceMessageId, normalized(turn.text)],
    ...history
      .filter(entry => entry.actor === "customer")
      .map(entry => [entry.messageId, normalized(entry.text)] as const),
  ]);
  const excerpts = assessment.purposes.map(purpose => purpose.evidence);
  if (assessment.explicitHumanRequest) {
    if (!assessment.explicitHumanEvidence) return false;
    excerpts.push(assessment.explicitHumanEvidence);
  } else if (assessment.explicitHumanEvidence !== null) {
    return false;
  }
  return excerpts.every(evidence =>
    customerMessages
      .get(evidence.messageId)
      ?.includes(normalized(evidence.excerpt)),
  );
}

function possibleDestination(kind: PurposeKind): ReceptionDestination {
  if (kind === "commercial") return "sales";
  if (kind === "current_service_support") return "support";
  return "human";
}

function distinctPurposes(assessment: PurposeAssessment): PurposeKind[] {
  return [...new Set(assessment.purposes.map(purpose => purpose.kind))];
}

function chooseDestination(input: RoutingInput): {
  destination: ReceptionDestination;
  reason: ReceptionReason;
} {
  if (!evidenceIsBound(input.assessment, input.turn, input.history)) {
    return { destination: "human", reason: "invalid_model_evidence" };
  }
  if (input.assessment.explicitHumanRequest) {
    return { destination: "human", reason: "explicit_human_request" };
  }
  const purposes = distinctPurposes(input.assessment);
  if (new Set(purposes.map(possibleDestination)).size > 1) {
    return { destination: "human", reason: "multiple_destinations" };
  }
  if (input.assessment.confidence !== "high") {
    return { destination: "human", reason: "uncertain_assessment" };
  }
  if (purposes.some(purpose => purpose === "general" || purpose === "uncovered")) {
    return { destination: "human", reason: "uncovered_purpose" };
  }
  if (
    input.customerStatus.status === "enrolled" &&
    purposes.includes("commercial")
  ) {
    return { destination: "human", reason: "enrolled_commercial_request" };
  }
  if (purposes.includes("current_service_support")) {
    return { destination: "support", reason: "current_service_support" };
  }
  return { destination: "sales", reason: "prospective_commercial_request" };
}

export function decideReceptionRoute(
  input: RoutingInput,
): ReceptionRoutingDecision {
  const selected = chooseDestination(input);
  return {
    decisionId: `reception:${input.turn.eventId}`,
    sourceEventId: input.turn.eventId,
    turnId: input.turn.turnId,
    contactId: input.turn.contactId,
    conversationGenerationId: input.conversationGenerationId,
    destination: selected.destination,
    reason: selected.reason,
    customerStatus: input.customerStatus.status,
    customerStatusSourceVersion: input.customerStatus.sourceVersion,
    purposes: distinctPurposes(input.assessment),
    evidence: input.assessment.purposes.map(purpose => purpose.evidence),
    createdAt: input.decidedAt,
  };
}

export function resolveAutomatedOwner(
  providerOwner: ProviderOwner,
  automationAllowed: boolean,
): "reception" | "sales" | "support" | null {
  if (!automationAllowed) return null;
  if (providerOwner === "sales" || providerOwner === "support") {
    return providerOwner;
  }
  if (providerOwner === "unassigned" || providerOwner === "reception") {
    return "reception";
  }
  return null;
}

export function createReceptionRoutingTransition(input: {
  decision: ReceptionRoutingDecision;
  assignmentReceipt: ProviderEffectReceipt;
  originalTurn: InboundCustomerMessage;
  activatedAt: string;
  existingActivationIds: ReadonlySet<string>;
}): DestinationActivation | null {
  if (
    input.assignmentReceipt.kind !== "assignment" ||
    input.assignmentReceipt.status !== "confirmed" ||
    input.decision.destination === "human"
  ) {
    return null;
  }
  const activationId = `activation:${input.decision.decisionId}`;
  if (input.existingActivationIds.has(activationId)) return null;
  return {
    activationId,
    decisionId: input.decision.decisionId,
    destination: input.decision.destination,
    conversationGenerationId: input.decision.conversationGenerationId,
    createdAt: input.activatedAt,
    originalTurn: input.originalTurn,
  };
}

export function createAssignedOwnerActivation(input: {
  destination: "sales" | "support";
  conversationGenerationId: string;
  originalTurn: InboundCustomerMessage;
  activatedAt: string;
  existingActivationIds: ReadonlySet<string>;
}): DestinationActivation | null {
  const decisionId = `assigned:${input.originalTurn.eventId}:${input.destination}`;
  const activationId = `activation:${decisionId}`;
  if (input.existingActivationIds.has(activationId)) return null;
  return {
    activationId,
    decisionId,
    destination: input.destination,
    conversationGenerationId: input.conversationGenerationId,
    createdAt: input.activatedAt,
    originalTurn: input.originalTurn,
  };
}

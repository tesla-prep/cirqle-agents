import type { CustomerFacingConfiguration } from "../config.js";
import {
  composeReceptionAcknowledgement,
  validateReplyPresentation,
} from "../communication-guidelines.js";
import type { InboundCustomerMessage } from "../contracts.js";
import type { CustomerCapabilities } from "../capabilities.js";
import type { DestinationAgent } from "../destination-agent.js";
import type { ReceptionClassifier } from "../reception-classifier.js";
import type { RespondIoGateway } from "../respond-io-gateway.js";
import type { CustomerFacingActivities } from "./contracts.js";

export function createCustomerFacingActivities(input: {
  configuration: CustomerFacingConfiguration;
  capabilities: CustomerCapabilities;
  classifier: ReceptionClassifier;
  respondIo: RespondIoGateway;
  destinationAgent: DestinationAgent;
}): CustomerFacingActivities {
  return {
    getRespondRoutingHistory: async turn =>
      await input.respondIo.getRoutingHistory(turn),
    assessReceptionPurpose: async ({ turn, history }) =>
      await input.classifier.assess(turn, history),
    getCustomerRoutingStatus: async turn =>
      await input.capabilities.getCustomerRoutingStatus({
        email: turn.identifiers.email,
        phone: turn.identifiers.phone,
        crmIdentity: turn.identifiers.crmIdentity,
      }),
    getCurrentProviderOwner: async contactId =>
      await input.respondIo.getCurrentProviderOwner(contactId),
    recordAutomationPermission: async record =>
      await input.capabilities.recordAutomationPermission(record),
    recordRoutingDecision: async decision =>
      await input.capabilities.recordRoutingDecision(decision),
    recordEffectIntent: async intent =>
      await input.capabilities.recordEffectIntent(intent),
    ensureRespondAssignment: async ({ decision, turn }) =>
      await input.respondIo.ensureAssignment({
        decisionId: decision.decisionId,
        contactId: decision.contactId,
        destination: decision.destination,
        recordedAt: decision.createdAt,
        turn,
      }),
    prepareReceptionAcknowledgement: async ({ turn, evaluatedAt }) =>
      await prepareAcknowledgement(
        input.configuration,
        input.capabilities,
        turn,
        evaluatedAt,
      ),
    sendRespondAcknowledgement: async command =>
      await input.respondIo.sendAcknowledgement(command),
    reconcileRespondAcknowledgement: async command =>
      await input.respondIo.reconcileAcknowledgement(command),
    recordEffectReceipt: async receipt =>
      await input.capabilities.recordEffectReceipt(receipt),
    recordDestinationActivation: async activation =>
      await input.capabilities.recordDestinationActivation(activation),
    prepareDestinationTurn: async command =>
      await input.destinationAgent.prepare({
        ...command,
        history: await input.respondIo.getRoutingHistory(command.turn),
      }),
    revalidateDestinationReply: async command =>
      await input.destinationAgent.revalidateReply(command),
    sendAgentReply: async command =>
      await input.respondIo.sendAgentReply(command),
    reconcileAgentReply: async command =>
      await input.respondIo.reconcileAgentReply(command),
    ensureDestinationHandoff: async command =>
      await input.respondIo.ensureAssignment({
        decisionId: command.decisionId,
        contactId: command.turn.contactId,
        destination: "human",
        recordedAt: command.recordedAt,
        turn: command.turn,
      }),
    addInternalHandoffComment: async command =>
      await input.respondIo.addInternalComment(command),
    recordConversationOutcome: async outcome =>
      await input.capabilities.recordConversationOutcome(outcome),
    prepareRecoveryNudge: async command =>
      await input.destinationAgent.prepareRecoveryNudge(command),
  };
}

async function prepareAcknowledgement(
  configuration: CustomerFacingConfiguration,
  capabilities: CustomerCapabilities,
  turn: InboundCustomerMessage,
  evaluatedAt: string,
) {
  const snapshot = await capabilities.getCommunicationGuidelines(
    turn.channel,
    evaluatedAt,
  );
  const candidate = composeReceptionAcknowledgement(turn.channel);
  const validation = validateReplyPresentation({
    candidate,
    channel: turn.channel,
    customerUsedEmoji: turn.customerUsedEmoji,
    expectedResourceId: configuration.guidelinesResourceId,
    evaluatedAt,
    maxSnapshotAgeMs: configuration.limits.guidelinesMaxAgeMs,
    snapshot,
  });
  if (!validation.approved) {
    return {
      status: "suppressed" as const,
      guidelinesResourceVersion: validation.resourceVersion,
      violatedRuleIds: validation.violatedRuleIds,
    };
  }
  return {
    status: "approved" as const,
    text: candidate,
    guidelinesResourceVersion: validation.resourceVersion,
  };
}

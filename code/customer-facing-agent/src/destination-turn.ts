import type { CustomerCapabilities } from "./capabilities.js";
import {
  validateAgentReplyPresentation,
  type CommunicationGuidelinesSnapshot,
} from "./communication-guidelines.js";
import type { CustomerFacingConfiguration } from "./config.js";
import type {
  AgentContentSnapshot,
  ConversationOutcome,
  DestinationConversationState,
  DestinationTurnPlan,
  DestinationTurnResult,
  InboundCustomerMessage,
  RoutingHistoryEntry,
} from "./contracts.js";
import { handoffOutcome } from "./conversation-outcomes.js";
import type {
  DestinationResponder,
  GroundingSource,
} from "./destination-responder.js";

/** What both destination agents need to answer one turn. */
export type DestinationTurnContext = {
  configuration: CustomerFacingConfiguration;
  capabilities: CustomerCapabilities;
  responder: DestinationResponder;
};

export type DestinationTurnInput = {
  destination: "sales" | "support";
  conversationGenerationId: string;
  turn: InboundCustomerMessage;
  history: readonly RoutingHistoryEntry[];
  state: DestinationConversationState;
  evaluatedAt: string;
};

export type HandoffReason = Extract<
  DestinationTurnPlan,
  { status: "handoff" }
>["reason"];

/**
 * Checks a candidate reply against the live guidelines snapshot. The resource
 * identity and freshness bounds come from configuration, so callers pass only
 * what is actually about this turn.
 */
export function approvePresentation(
  context: DestinationTurnContext,
  input: { turn: InboundCustomerMessage; evaluatedAt: string },
  candidate: string,
  guidelines: CommunicationGuidelinesSnapshot,
): { approved: boolean; resourceVersion: string } {
  return validateAgentReplyPresentation({
    candidate,
    channel: input.turn.channel,
    customerUsedEmoji: input.turn.customerUsedEmoji,
    expectedResourceId: context.configuration.guidelinesResourceId,
    evaluatedAt: input.evaluatedAt,
    maxSnapshotAgeMs: context.configuration.limits.guidelinesMaxAgeMs,
    snapshot: guidelines,
  });
}

export function contentNamespace(
  destination: "sales" | "support",
): "sales" | "customer_support" {
  return destination === "sales" ? "sales" : "customer_support";
}

export function sourcesFrom(
  content: AgentContentSnapshot,
  guidelines: CommunicationGuidelinesSnapshot,
): GroundingSource[] {
  return [
    ...content.versions.map(version => ({
      sourceId: `agent-content:${version.slot}:${version.versionId}`,
      text: contentText(version.payload),
    })),
    {
      sourceId: `communication-guidelines:${guidelines.resourceVersion}`,
      text: JSON.stringify({
        brandVoiceRules: guidelines.brandVoiceRules,
        prohibitedBehaviours: guidelines.prohibitedBehaviours,
        channelRules: guidelines.channelRules,
      }),
    },
  ];
}

function contentText(payload: unknown): string {
  if (typeof payload === "string") return payload;
  if (
    payload != null &&
    typeof payload === "object" &&
    !Array.isArray(payload) &&
    typeof (payload as { text?: unknown }).text === "string"
  ) {
    return (payload as { text: string }).text;
  }
  return JSON.stringify(payload);
}

/**
 * Hands the turn to a person. Rollout and capability gaps are the agent's own
 * problem, so they carry no CRM outcome; every other reason is a real
 * conversation a person now owns.
 */
export function handoffTurn(
  input: DestinationTurnInput,
  decisionId: string,
  reason: HandoffReason,
  contentSnapshotId: string | null,
  options: {
    state?: DestinationConversationState;
    acknowledgement?: Extract<
      DestinationTurnPlan,
      { status: "handoff" }
    >["acknowledgement"];
    crmOutcome?: ConversationOutcome;
  } = {},
): DestinationTurnResult {
  return {
    state: options.state ?? input.state,
    plan: {
      decisionId,
      destination: input.destination,
      status: "handoff",
      reason,
      contentSnapshotId,
      guidelinesResourceVersion: null,
      crmOutcome:
        options.crmOutcome ??
        (reason === "rollout_disabled" || reason === "capability_unavailable"
          ? null
          : handoffOutcome(decisionId, input.destination, input.turn)),
      recoveryNudge: null,
      acknowledgement: options.acknowledgement ?? null,
    },
  };
}

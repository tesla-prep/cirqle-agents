import type { CustomerCapabilities } from "./capabilities.js";
import type { CustomerFacingConfiguration } from "./config.js";
import type {
  DestinationConversationState,
  DestinationTurnPlan,
  DestinationTurnResult,
  InboundCustomerMessage,
} from "./contracts.js";
import type { DestinationResponder } from "./destination-responder.js";
import {
  approvePresentation,
  contentNamespace,
  handoffTurn,
  type DestinationTurnContext,
  type DestinationTurnInput,
} from "./destination-turn.js";
import { prepareSalesTurn } from "./sales-turn.js";
import { prepareSupportTurn } from "./support-turn.js";

/**
 * Routes a turn to the Sales or Customer Support agent. Everything both must
 * obey — rollout flags, content readiness, guideline presentation — is decided
 * here, so neither agent can quietly disagree with the other.
 */
export class DestinationAgent {
  private readonly context: DestinationTurnContext;

  constructor(
    configuration: CustomerFacingConfiguration,
    capabilities: CustomerCapabilities,
    responder: DestinationResponder,
  ) {
    this.context = { configuration, capabilities, responder };
  }

  async prepare(input: DestinationTurnInput): Promise<DestinationTurnResult> {
    const decisionId = `agent:${input.destination}:${input.turn.eventId}`;
    if (!rolloutEnabled(input.destination, input.turn.policy)) {
      return handoffTurn(input, decisionId, "rollout_disabled", null);
    }
    try {
      const [content, guidelines] = await Promise.all([
        this.context.capabilities.getAgentContentSnapshot(
          contentNamespace(input.destination),
          input.evaluatedAt,
        ),
        this.context.capabilities.getCommunicationGuidelines(
          input.turn.channel,
          input.evaluatedAt,
        ),
      ]);
      if (content == null) {
        return handoffTurn(input, decisionId, "content_not_ready", null);
      }
      return input.destination === "support"
        ? await prepareSupportTurn(
            this.context,
            input,
            decisionId,
            content,
            guidelines,
          )
        : await prepareSalesTurn(
            this.context,
            input,
            decisionId,
            content,
            guidelines,
          );
    } catch {
      return handoffTurn(input, decisionId, "capability_unavailable", null);
    }
  }

  async prepareRecoveryNudge(input: {
    turn: InboundCustomerMessage;
    text: string;
    evaluatedAt: string;
  }): Promise<{
    text: string;
    guidelinesResourceVersion: string;
    contentSnapshotId: string;
  } | null> {
    if (!input.turn.policy.salesEnabled) return null;
    const [content, guidelines] = await Promise.all([
      this.context.capabilities.getAgentContentSnapshot(
        "sales",
        input.evaluatedAt,
      ),
      this.context.capabilities.getCommunicationGuidelines(
        input.turn.channel,
        input.evaluatedAt,
      ),
    ]);
    if (content == null) return null;
    // The nudge was drafted minutes ago; today's guidelines decide whether the
    // text that will actually be sent may still go out.
    const presentation = approvePresentation(
      this.context,
      input,
      input.text,
      guidelines,
    );
    return presentation.approved
      ? {
          text: input.text,
          guidelinesResourceVersion: presentation.resourceVersion,
          contentSnapshotId: content.snapshotId,
        }
      : null;
  }

  /**
   * Re-checks an approved reply immediately before it is sent: content and
   * guidelines must still be the exact versions it was written against, and a
   * support answer must still be bound to the identity it was written for.
   */
  async revalidateReply(input: {
    destination: "sales" | "support";
    reason: Extract<DestinationTurnPlan, { status: "reply" }>["reason"];
    conversationGenerationId: string;
    turn: InboundCustomerMessage;
    state: DestinationConversationState;
    text: string;
    contentSnapshotId: string;
    guidelinesResourceVersion: string;
    evaluatedAt: string;
  }): Promise<boolean> {
    if (!rolloutEnabled(input.destination, input.turn.policy)) return false;
    const [content, guidelines] = await Promise.all([
      this.context.capabilities.getAgentContentSnapshot(
        contentNamespace(input.destination),
        input.evaluatedAt,
      ),
      this.context.capabilities.getCommunicationGuidelines(
        input.turn.channel,
        input.evaluatedAt,
      ),
    ]);
    if (
      content?.snapshotId !== input.contentSnapshotId ||
      guidelines.resourceVersion !== input.guidelinesResourceVersion
    ) {
      return false;
    }
    if (
      input.destination === "support" &&
      input.reason !== "identity_confirmation" &&
      !identityStillBound(
        input.state,
        input.conversationGenerationId,
        input.turn,
      )
    ) {
      return false;
    }
    return approvePresentation(this.context, input, input.text, guidelines)
      .approved;
  }
}

function rolloutEnabled(
  destination: "sales" | "support",
  policy: InboundCustomerMessage["policy"],
): boolean {
  return destination === "sales" ? policy.salesEnabled : policy.supportEnabled;
}

function identityStillBound(
  state: DestinationConversationState,
  conversationGenerationId: string,
  turn: InboundCustomerMessage,
): boolean {
  const binding = state.support.identityBinding;
  return (
    binding?.conversationGenerationId === conversationGenerationId &&
    binding.providerContactReference === String(turn.contactId)
  );
}

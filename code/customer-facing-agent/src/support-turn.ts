import { readSupportConfiguration } from "./agent-content.js";
import { deescalationCopy, identityChallengeCopy } from "./channel-copy.js";
import type { CommunicationGuidelinesSnapshot } from "./communication-guidelines.js";
import type {
  AgentContentSnapshot,
  CustomerRecordLookup,
  DestinationConversationState,
  DestinationTurnResult,
  InboundCustomerMessage,
} from "./contracts.js";
import { supportOutcome } from "./conversation-outcomes.js";
import {
  commercialOrAccountAction,
  configuredSupportHandoff,
  negativeCustomerSentiment,
} from "./customer-guardrails.js";
import {
  customerIdentifiers,
  identityFromText,
  matchesRecordIdentity,
} from "./customer-identity.js";
import { validateGroundedProposal } from "./destination-responder.js";
import type { GroundingSource } from "./destination-responder.js";
import {
  approvePresentation,
  handoffTurn,
  sourcesFrom,
  type DestinationTurnContext,
  type DestinationTurnInput,
} from "./destination-turn.js";

type SupportState = DestinationConversationState["support"];
type IdentityBinding = NonNullable<SupportState["identityBinding"]>;
type MatchedCustomerRecord = Extract<CustomerRecordLookup, { outcome: "matched" }>;

type IdentityResolution =
  | {
      kind: "ready";
      binding: IdentityBinding;
      record: MatchedCustomerRecord | null;
      turn: InboundCustomerMessage;
    }
  | { kind: "challenge"; challenge: NonNullable<SupportState["identityChallenge"]> }
  | { kind: "handoff"; reason: "identity_unavailable" | "identity_ambiguous" };

/** Identity is bound per generation; a new generation must prove it again. */
function supportStateForGeneration(
  state: SupportState,
  conversationGenerationId: string,
): SupportState {
  const belongsToGeneration =
    state.identityBinding?.conversationGenerationId ===
      conversationGenerationId ||
    state.identityChallenge?.conversationGenerationId ===
      conversationGenerationId ||
    state.deescalationGenerationId === conversationGenerationId;
  return belongsToGeneration
    ? state
    : {
        identityBinding: null,
        identityChallenge: null,
        deescalationLatched: false,
        deescalationGenerationId: conversationGenerationId,
      };
}

function customerRecordSource(record: MatchedCustomerRecord): GroundingSource {
  return {
    sourceId: `customer-record:${record.sourceVersion}`,
    text: JSON.stringify({
      lifecycleStage: record.record.lifecycleStage,
      profile: record.record.profile,
    }),
  };
}

async function resolveIdentity(
  context: DestinationTurnContext,
  input: DestinationTurnInput,
): Promise<IdentityResolution> {
  const support = input.state.support;
  const existing = support.identityBinding;
  if (
    existing?.conversationGenerationId === input.conversationGenerationId &&
    existing.providerContactReference === String(input.turn.contactId)
  ) {
    const record = await context.capabilities.getCustomerRecord({
      contactId: input.turn.contactId,
      email: null,
      phone: null,
      crmIdentity: `hubspot:${existing.customerRecordId}`,
    });
    if (record.outcome === "ambiguous") {
      return { kind: "handoff", reason: "identity_ambiguous" };
    }
    if (record.outcome === "matched") {
      return record.record.recordId === existing.customerRecordId
        ? { kind: "ready", binding: existing, record, turn: input.turn }
        : { kind: "handoff", reason: "identity_ambiguous" };
    }
    if (record.outcome === "no_match") {
      return { kind: "handoff", reason: "identity_unavailable" };
    }
    return { kind: "ready", binding: existing, record: null, turn: input.turn };
  }

  const challenge = support.identityChallenge;
  if (challenge?.conversationGenerationId === input.conversationGenerationId) {
    const submitted = identityFromText(input.turn.text);
    if (submitted.email == null && submitted.phone == null) {
      return { kind: "handoff", reason: "identity_unavailable" };
    }
    const record = await context.capabilities.getCustomerRecord({
      contactId: input.turn.contactId,
      email: submitted.email,
      phone: submitted.phone,
      crmIdentity: null,
    });
    if (record.outcome === "ambiguous") {
      return { kind: "handoff", reason: "identity_ambiguous" };
    }
    if (
      record.outcome !== "matched" ||
      record.record.recordId !== challenge.customerRecordId
    ) {
      return { kind: "handoff", reason: "identity_unavailable" };
    }
    return {
      kind: "ready",
      binding: {
        conversationGenerationId: input.conversationGenerationId,
        providerContactReference: String(input.turn.contactId),
        customerRecordId: record.record.recordId,
        sourceVersion: record.sourceVersion,
        confirmedAt: input.evaluatedAt,
      },
      record,
      turn: challenge.pendingTurn,
    };
  }

  const extracted = identityFromText(input.turn.text);
  const record = await context.capabilities.getCustomerRecord({
    contactId: input.turn.contactId,
    email: extracted.email ?? input.turn.identifiers.email,
    phone: extracted.phone ?? input.turn.identifiers.phone,
    crmIdentity: input.turn.identifiers.crmIdentity,
  });
  if (record.outcome === "ambiguous") {
    return { kind: "handoff", reason: "identity_ambiguous" };
  }
  if (record.outcome !== "matched" || customerIdentifiers(record).length === 0) {
    return { kind: "handoff", reason: "identity_unavailable" };
  }
  if (matchesRecordIdentity(input.turn.text, record)) {
    return {
      kind: "ready",
      binding: {
        conversationGenerationId: input.conversationGenerationId,
        providerContactReference: String(input.turn.contactId),
        customerRecordId: record.record.recordId,
        sourceVersion: record.sourceVersion,
        confirmedAt: input.evaluatedAt,
      },
      record,
      turn: input.turn,
    };
  }
  return {
    kind: "challenge",
    challenge: {
      conversationGenerationId: input.conversationGenerationId,
      customerRecordId: record.record.recordId,
      sourceVersion: record.sourceVersion,
      pendingTurn: input.turn,
    },
  };
}

/** Once a customer is upset, the agent apologises and stops answering. */
function deescalationHandoff(
  context: DestinationTurnContext,
  input: DestinationTurnInput,
  decisionId: string,
  contentSnapshotId: string,
  guidelines: CommunicationGuidelinesSnapshot,
): DestinationTurnResult {
  const text = deescalationCopy(input.turn.channel);
  const presentation = approvePresentation(context, input, text, guidelines);
  return handoffTurn(
    input,
    decisionId,
    "negative_or_uncertain_sentiment",
    contentSnapshotId,
    {
      state: {
        ...input.state,
        support: {
          ...input.state.support,
          identityChallenge: null,
          deescalationLatched: true,
          deescalationGenerationId: input.conversationGenerationId,
        },
      },
      acknowledgement: presentation.approved
        ? { text, guidelinesResourceVersion: presentation.resourceVersion }
        : null,
    },
  );
}

export async function prepareSupportTurn(
  context: DestinationTurnContext,
  input: DestinationTurnInput,
  decisionId: string,
  content: AgentContentSnapshot,
  guidelines: CommunicationGuidelinesSnapshot,
): Promise<DestinationTurnResult> {
  const configuration = readSupportConfiguration(content);
  if (configuration == null) {
    return handoffTurn(input, decisionId, "content_not_ready", content.snapshotId);
  }
  const support = supportStateForGeneration(
    input.state.support,
    input.conversationGenerationId,
  );
  const active = { ...input, state: { ...input.state, support } };
  const customerText = input.turn.text;
  if (support.deescalationLatched || negativeCustomerSentiment(customerText)) {
    return deescalationHandoff(
      context,
      active,
      decisionId,
      content.snapshotId,
      guidelines,
    );
  }
  if (
    commercialOrAccountAction(customerText) ||
    configuredSupportHandoff(customerText, configuration.handoffTriggers)
  ) {
    return handoffTurn(
      active,
      decisionId,
      "commercial_or_account_action",
      content.snapshotId,
    );
  }
  const identity = await resolveIdentity(context, active);
  if (identity.kind === "handoff") {
    return handoffTurn(active, decisionId, identity.reason, content.snapshotId);
  }
  if (identity.kind === "challenge") {
    const text = identityChallengeCopy(input.turn.channel);
    const presentation = approvePresentation(context, input, text, guidelines);
    if (!presentation.approved) {
      return handoffTurn(
        input,
        decisionId,
        "policy_requires_human",
        content.snapshotId,
      );
    }
    return {
      state: {
        ...active.state,
        support: {
          ...support,
          identityBinding: null,
          identityChallenge: identity.challenge,
        },
      },
      plan: {
        decisionId,
        destination: "support",
        status: "reply",
        reason: "identity_confirmation",
        text,
        contentSnapshotId: content.snapshotId,
        guidelinesResourceVersion: presentation.resourceVersion,
        crmOutcome: null,
        recoveryNudge: null,
      },
    };
  }

  const turn = identity.turn;
  const sources = sourcesFrom(content, guidelines);
  if (identity.record != null) {
    sources.push(customerRecordSource(identity.record));
  }
  const knowledge = await context.capabilities.searchCustomerKnowledge({
    query: turn.text,
    contactId: turn.contactId,
    conversationGenerationId: input.conversationGenerationId,
    customerRecordId: identity.binding.customerRecordId,
    identityBindingConfirmedAt: identity.binding.confirmedAt,
  });
  sources.push(
    ...knowledge.results.map(result => ({
      sourceId: `gbrain:${knowledge.snapshotId}:${result.sourceId}:${result.contentHash}`,
      text: result.text,
    })),
  );
  const proposal = await context.responder.respond({
    destination: "support",
    turn,
    history: input.history,
    sources,
    state: active.state,
  });
  if (proposal.sentiment === "negative" || proposal.sentiment === "uncertain") {
    return deescalationHandoff(
      context,
      active,
      decisionId,
      content.snapshotId,
      guidelines,
    );
  }
  const grounding = validateGroundedProposal({
    destination: "support",
    proposal,
    sources,
    customerText: turn.text,
    allowedQualificationFields: new Set(),
    allowedConversionGoals: new Set(),
  });
  if (
    !grounding.approved ||
    proposal.action === "handoff" ||
    proposal.reply == null
  ) {
    return handoffTurn(input, decisionId, "grounding_failed", content.snapshotId);
  }
  const presentation = approvePresentation(
    context,
    { turn, evaluatedAt: input.evaluatedAt },
    proposal.reply,
    guidelines,
  );
  if (!presentation.approved) {
    return handoffTurn(
      input,
      decisionId,
      "policy_requires_human",
      content.snapshotId,
    );
  }
  return {
    state: {
      ...active.state,
      support: {
        identityBinding: identity.binding,
        identityChallenge: null,
        deescalationLatched: false,
        deescalationGenerationId: input.conversationGenerationId,
      },
    },
    plan: {
      decisionId,
      destination: "support",
      status: "reply",
      reason: proposal.reply.includes("?")
        ? "qualification_question"
        : "grounded_answer",
      text: proposal.reply,
      contentSnapshotId: content.snapshotId,
      guidelinesResourceVersion: presentation.resourceVersion,
      crmOutcome: supportOutcome(
        decisionId,
        turn,
        identity.binding.customerRecordId,
      ),
      recoveryNudge: null,
    },
  };
}

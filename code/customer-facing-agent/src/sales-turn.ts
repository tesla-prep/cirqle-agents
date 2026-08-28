import { recoveryNudgeCopy } from "./channel-copy.js";
import type { CommunicationGuidelinesSnapshot } from "./communication-guidelines.js";
import type { SalesAutomationConfiguration } from "./config.js";
import type {
  AgentContentSnapshot,
  DestinationConversationState,
  DestinationTurnResult,
} from "./contracts.js";
import {
  salesOutcome,
} from "./conversation-outcomes.js";
import { validateGroundedProposal } from "./destination-responder.js";
import {
  approvePresentation,
  handoffTurn,
  knowledgeSourcesFrom,
  type DestinationTurnContext,
  type DestinationTurnInput,
} from "./destination-turn.js";
import { salesAutomationFromContent } from "./sales-conversion-goals.js";

/** A new generation starts qualification over: earlier answers may be stale. */
function salesStateForGeneration(
  state: DestinationConversationState,
  conversationGenerationId: string,
): DestinationConversationState {
  if (state.sales.conversationGenerationId === conversationGenerationId) {
    return state;
  }
  return {
    ...state,
    sales: {
      conversationGenerationId,
      qualification: {},
      selectedGoalId: null,
      recoveryNudgeSent: false,
    },
  };
}

function scheduleRecoveryNudge(
  context: DestinationTurnContext,
  input: DestinationTurnInput,
  configuration: SalesAutomationConfiguration,
  guidelines: CommunicationGuidelinesSnapshot,
): { dueAt: string; text: string } | null {
  const text = recoveryNudgeCopy(input.turn.channel);
  if (!approvePresentation(context, input, text, guidelines).approved) {
    return null;
  }
  const delayMinutes =
    input.turn.channel === "email"
      ? configuration.recoveryPolicy.emailDelayMinutes
      : configuration.recoveryPolicy.chatDelayMinutes;
  return {
    dueAt: new Date(
      new Date(input.evaluatedAt).getTime() + delayMinutes * 60_000,
    ).toISOString(),
    text,
  };
}

export async function prepareSalesTurn(
  context: DestinationTurnContext,
  input: DestinationTurnInput,
  decisionId: string,
  content: AgentContentSnapshot,
  guidelines: CommunicationGuidelinesSnapshot,
): Promise<DestinationTurnResult> {
  const configuration = salesAutomationFromContent(
    content,
    context.configuration.salesAutomation,
  );
  const state = salesStateForGeneration(
    input.state,
    input.conversationGenerationId,
  );
  const active = { ...input, state };
  const customerText = input.turn.text;
  const handoff = await context.responder.assessHandoff({
    destination: "sales",
    turn: input.turn,
    history: input.history,
  });
  if (handoff.action === "handoff") {
    return handoffTurn(
      active,
      decisionId,
      handoff.reason ?? "policy_requires_human",
      content.snapshotId,
      {
        summaryEnglish: handoff.summaryEnglish,
      },
    );
  }
  const sources = knowledgeSourcesFrom(content);
  const proposal = await context.responder.respond({
    destination: "sales",
    turn: input.turn,
    history: input.history,
    sources,
    state,
    guidelines,
    salesAutomation: configuration,
  });
  if (proposal.sentiment === "negative" || proposal.sentiment === "uncertain") {
    return handoffTurn(
      active,
      decisionId,
      "negative_or_uncertain_sentiment",
      content.snapshotId,
    );
  }
  const grounding = validateGroundedProposal({
    destination: "sales",
    proposal,
    sources,
    customerText,
    allowedQualificationFields: new Set(configuration.qualificationFields),
    allowedConversionGoals: new Set(
      configuration.conversionGoals
        .filter(goal => goal.enabled)
        .map(goal => goal.id),
    ),
  });
  if (!grounding.approved) {
    return handoffTurn(input, decisionId, "grounding_failed", content.snapshotId);
  }
  if (proposal.action === "handoff" || proposal.reply == null) {
    return handoffTurn(
      active,
      decisionId,
      "policy_requires_human",
      content.snapshotId,
      { summaryEnglish: proposal.handoffReason },
    );
  }
  const qualification = { ...state.sales.qualification };
  for (const [field, value] of Object.entries(proposal.qualificationUpdates)) {
    if (qualification[field]?.value === value) continue;
    qualification[field] = {
      value,
      sourceMessageId: input.turn.sourceMessageId,
      capturedAt: input.evaluatedAt,
    };
  }
  const selectedGoalId =
    proposal.conversionGoalId ?? state.sales.selectedGoalId;
  const selectedGoal = proposal.conversionGoalId == null
    ? null
    : configuration.conversionGoals.find(
        goal => goal.enabled && goal.id === proposal.conversionGoalId,
      ) ?? null;
  const goalChanged =
    state.sales.selectedGoalId != null &&
    proposal.conversionGoalId != null &&
    proposal.conversionGoalId !== state.sales.selectedGoalId;
  const goalMissesRequiredFields = selectedGoal != null &&
    [
      ...configuration.requiredQualificationFields,
      ...selectedGoal.requiredQualificationFields,
    ].some(
      field => qualification[field] == null,
    );
  const asksAnsweredField =
    proposal.qualificationQuestionField != null &&
    qualification[proposal.qualificationQuestionField] != null;
  if (goalChanged || goalMissesRequiredFields || asksAnsweredField) {
    return handoffTurn(
      input,
      decisionId,
      "policy_requires_human",
      content.snapshotId,
    );
  }
  const nextState: DestinationConversationState = {
    ...state,
    sales: {
      ...state.sales,
      conversationGenerationId: input.conversationGenerationId,
      qualification,
      selectedGoalId,
    },
  };
  if (selectedGoal != null) {
    return handoffTurn(
      { ...input, state: nextState },
      decisionId,
      "policy_requires_human",
      content.snapshotId,
      {
        state: nextState,
        summaryEnglish:
          `The customer reached the "${selectedGoal.name}" conversion goal. ` +
          selectedGoal.eligibility,
      },
    );
  }
  const presentation = approvePresentation(
    context,
    input,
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
  const asksQualification = proposal.reply.includes("?");
  return {
    state: nextState,
    plan: {
      decisionId,
      destination: "sales",
      status: "reply",
      reason: asksQualification ? "qualification_question" : "grounded_answer",
      text: proposal.reply,
      contentSnapshotId: content.snapshotId,
      guidelinesResourceVersion: presentation.resourceVersion,
      crmOutcome: salesOutcome(
        decisionId,
        input.turn,
        qualification,
        selectedGoalId,
      ),
      recoveryNudge:
        asksQualification && !state.sales.recoveryNudgeSent
          ? scheduleRecoveryNudge(context, input, configuration, guidelines)
          : null,
    },
  };
}

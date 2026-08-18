import type { Agent } from "@openai/agents";
import { Context } from "@temporalio/activity";

import type {
  CrmAgentRuntime,
  CrmRunProgressSink,
  CrmRunState,
} from "../runtime.js";
import {
  materializeProposalBatch,
  proposalBuilderOutputSchema,
  proposalBuilderPrompt,
} from "../proposals.js";
import {
  reviewInterpreterOutputSchema,
  reviewInterpreterPrompt,
} from "../review.js";
import type { TelegramReviewPublisher } from "../telegram-review.js";
import {
  reconcileGBrain,
  type GBrainRevisionReader,
} from "../reconciliation.js";
import type { CrmWorkflowActivities } from "./workflow-contracts.js";

export function createCrmActivities(input: {
  approvedOutcomeAgent: Agent<CrmRunState>;
  telegramAgent: Agent<CrmRunState>;
  mcpConversationAgent: Agent<CrmRunState>;
  proposalBuilderAgent: Agent<
    CrmRunState,
    typeof proposalBuilderOutputSchema
  >;
  reviewInterpreterAgent: Agent<
    CrmRunState,
    typeof reviewInterpreterOutputSchema
  >;
  telegramReviewPublisher: TelegramReviewPublisher;
  gbrain: GBrainRevisionReader;
  runtime: CrmAgentRuntime;
}): CrmWorkflowActivities {
  return {
    processApprovedOutcome: async ({ clientId, outcome }) => {
      const result = await input.runtime.run(
        input.approvedOutcomeAgent,
        JSON.stringify({ source: "approved_agent", outcome }),
        {
          source: "approved_agent",
          expectedOutcomeId: outcome.outcomeId,
          expectedProducer: clientId,
          expectedOutcome: outcome,
        },
      );
      if (result.kind !== "terminal") {
        throw new Error("Approved-agent run returned clarification prose.");
      }
      return result.result;
    },
    processMcpConversation: async (turn) =>
      await input.runtime.run(
        input.mcpConversationAgent,
        JSON.stringify({
          source: "mcp",
          outcomeId: turn.outcomeId,
          producer: turn.producer,
          conversation: turn.conversation,
          currentMessage: turn.question,
        }),
        {
          source: "mcp",
          expectedOutcomeId: turn.outcomeId,
          expectedProducer: turn.producer,
        },
      ),
    processTelegramTurn: async (turn) => {
      const progressEvents: {
        sequence: number;
        progress: Parameters<CrmRunProgressSink>[0];
      }[] = [];
      return await input.runtime.run(
        input.telegramAgent,
        JSON.stringify({
          source: "telegram",
          outcomeId: turn.outcomeId,
          producer: turn.producer,
          conversation: turn.conversation,
          currentMessage: turn.text,
        }),
        {
          source: "telegram",
          expectedOutcomeId: turn.outcomeId,
          expectedProducer: turn.producer,
          progress: progress => {
            progressEvents.push({
              sequence: progressEvents.length + 1,
              progress,
            });
            Context.current().heartbeat({
              messageId: turn.messageId,
              events: [...progressEvents],
            });
          },
        },
      );
    },
    reconcileGBrain: async reconciliation =>
      await reconcileGBrain(reconciliation, input.gbrain),
    buildProposalBatch: async ({ reconciliation, reviewHistory }) => {
      const draftsByDeltaId = Object.fromEntries(
        await Promise.all(
          reconciliation.deltas.map(async delta => [
            delta.deltaId,
            await input.runtime.runProposalBuilder(
              input.proposalBuilderAgent,
              proposalBuilderPrompt(delta, reviewHistory),
            ),
          ]),
        ),
      );
      return materializeProposalBatch({
        reconciliation,
        draftsByDeltaId,
        reviewHistory,
      });
    },
    publishProposalBatch: async proposalBatch =>
      await input.telegramReviewPublisher.publish(proposalBatch),
    interpretReviewMessage: async reviewInput =>
      await input.runtime.runReviewInterpreter(
        input.reviewInterpreterAgent,
        reviewInterpreterPrompt(reviewInput),
      ),
  };
}

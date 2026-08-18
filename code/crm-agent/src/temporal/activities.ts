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
  type ProposalBuilderOutput,
} from "../proposals.js";
import {
  reviewInterpreterOutputSchema,
  reviewInterpreterPrompt,
} from "../review.js";
import type { TelegramReviewPublisher } from "../telegram-review.js";
import type { CrmMutationGateway } from "../mutation-gateway.js";
import {
  directRequestInterpretationSchema,
  directRequestPrompt,
} from "../direct-request.js";
import {
  reconcileGBrain,
  type GBrainRevisionReader,
} from "../reconciliation.js";
import type { CrmWorkflowActivities } from "./workflow-contracts.js";

export function createCrmActivities(input: {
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
  directRequestInterpreterAgent: Agent<
    CrmRunState,
    typeof directRequestInterpretationSchema
  >;
  telegramReviewPublisher: TelegramReviewPublisher;
  mutationGateway: CrmMutationGateway;
  gbrain: GBrainRevisionReader;
  runtime: CrmAgentRuntime;
}): CrmWorkflowActivities {
  return {
    processApprovedOutcome: async () => ({
      schemaVersion: "1",
      status: "review_required",
      reason: "authorization_required",
    }),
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
      const draftsByDeltaId: Record<string, ProposalBuilderOutput> = {};
      for (const delta of reconciliation.deltas) {
        draftsByDeltaId[delta.deltaId] =
          await input.runtime.runProposalBuilder(
            input.proposalBuilderAgent,
            proposalBuilderPrompt(delta, reviewHistory),
          );
      }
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
    applyCrmMutation: async authorization =>
      await input.mutationGateway.apply(authorization),
    interpretDirectRequest: async request =>
      await input.runtime.runDirectRequestInterpreter(
        input.directRequestInterpreterAgent,
        directRequestPrompt(request),
        request,
      ),
  };
}

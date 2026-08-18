import {
  OpenAIProvider,
  Runner,
  type Agent,
  type RunContext,
} from "@openai/agents";

import type { TelegramThinkingProgress } from "@cirqle/telegram";

import type { CrmAgentConfiguration } from "./config.js";
import type { ConversationOutcome, CrmResult } from "./contracts.js";
import {
  MODEL_HUBSPOT_OUTCOME_TOOL_NAME,
  parseHubSpotToolOutput,
  requireBoundHubSpotToolArguments,
} from "./hubspot-mcp.js";
import { parseTelegramModelOutput } from "./telegram-model-output.js";
import {
  proposalBuilderOutputSchema,
  type ProposalBuilderOutput,
} from "./proposals.js";
import {
  reviewInterpreterOutputSchema,
  type ReviewInterpreterOutput,
} from "./review.js";
import {
  directRequestInterpretationSchema,
  type DirectRequestInterpretation,
  type DirectRequestInterpretationInput,
  type DirectRequestExecutionResult,
} from "./direct-request.js";

type RunSource = "approved_agent" | "telegram" | "mcp";
export type CrmRunState = {
  source: RunSource;
  expectedOutcomeId: string;
  expectedProducer: string;
  expectedOutcome?: ConversationOutcome;
  progress?: CrmRunProgressSink;
  result?: CrmResult;
  evidenceError?: "tool_arguments_mismatch";
};

export type CrmRunProgressSink = (progress: TelegramThinkingProgress) => void;

type CrmRunOptions = Pick<
  CrmRunState,
  | "source"
  | "expectedOutcomeId"
  | "expectedProducer"
  | "expectedOutcome"
  | "progress"
>;

export type CrmRunResult =
  | { kind: "terminal"; result: CrmResult }
  | { kind: "conversation"; message: string; workedMs: number }
  | { kind: "direct"; result: DirectRequestExecutionResult };

export class CrmRunEvidenceError extends Error {
  constructor(
    readonly code:
      | "tool_arguments_mismatch"
      | "tool_missing"
      | "invalid_model_output",
  ) {
    super(`CRM run evidence gate rejected the run: ${code}.`);
    this.name = "CrmRunEvidenceError";
  }
}

function isHubSpotTool(name: string): boolean {
  return name === MODEL_HUBSPOT_OUTCOME_TOOL_NAME;
}

export class CrmAgentRuntime {
  private readonly provider: OpenAIProvider;
  private readonly runner: Runner;
  private readonly maxTurns: number;
  private readonly runTimeoutMs: number;

  constructor(configuration: CrmAgentConfiguration) {
    this.maxTurns = configuration.limits.maxModelTurns;
    this.runTimeoutMs = configuration.limits.runTimeoutMs;
    this.provider = new OpenAIProvider({
      apiKey: configuration.modelAuthToken,
      baseURL: configuration.modelBaseUrl,
      useResponses: true,
      useResponsesWebSocket: false,
    });
    this.runner = new Runner({
      modelProvider: this.provider,
      tracingDisabled: true,
      traceIncludeSensitiveData: false,
      modelSettings: { parallelToolCalls: false },
      toolNotFoundBehavior: "raise_error",
    });
    this.runner.on(
      "agent_tool_start",
      (context: RunContext<CrmRunState>, _agent, tool) => {
        context.context.progress?.({
          kind: "tool_started",
          toolName: tool.name,
        });
      },
    );
    this.runner.on(
      "agent_tool_end",
      (context: RunContext<CrmRunState>, _agent, tool, output, details) => {
        if (isHubSpotTool(tool.name)) {
          try {
            if (details.toolCall.type !== "function_call") {
              throw new CrmRunEvidenceError("tool_arguments_mismatch");
            }
            requireBoundHubSpotToolArguments(
              context.context,
              details.toolCall.arguments,
            );
          } catch {
            context.context.evidenceError = "tool_arguments_mismatch";
            return;
          }
          context.context.result = parseHubSpotToolOutput(output);
        }
        context.context.progress?.({
          kind: "tool_finished",
          toolName: tool.name,
        });
      },
    );
  }

  async run(
    agent: Agent<CrmRunState>,
    input: string,
    options: CrmRunOptions,
  ): Promise<CrmRunResult> {
    const state: CrmRunState = { ...options };
    const startedAt = Date.now();
    const run = await this.runner.run(agent, input, {
      context: state,
      maxTurns: this.maxTurns,
      signal: AbortSignal.timeout(this.runTimeoutMs),
    });
    if (state.evidenceError) throw new CrmRunEvidenceError(state.evidenceError);
    if (state.result) return { kind: "terminal", result: state.result };
    if (options.source === "telegram" || options.source === "mcp") {
      if (typeof run.finalOutput !== "string") {
        throw new CrmRunEvidenceError("invalid_model_output");
      }
      const response = parseTelegramModelOutput(run.finalOutput);
      if (response) return { ...response, workedMs: Date.now() - startedAt };
      throw new CrmRunEvidenceError("invalid_model_output");
    }
    throw new CrmRunEvidenceError("tool_missing");
  }

  async runProposalBuilder(
    agent: Agent<CrmRunState, typeof proposalBuilderOutputSchema>,
    input: string,
  ): Promise<ProposalBuilderOutput> {
    const result = await this.runner.run(agent, input, {
      context: {
        source: "approved_agent",
        expectedOutcomeId: "proposal-builder",
        expectedProducer: "reconciliation",
      },
      maxTurns: this.maxTurns,
      signal: AbortSignal.timeout(this.runTimeoutMs),
    });
    return proposalBuilderOutputSchema.parse(result.finalOutput);
  }

  async runReviewInterpreter(
    agent: Agent<CrmRunState, typeof reviewInterpreterOutputSchema>,
    input: string,
  ): Promise<ReviewInterpreterOutput> {
    const result = await this.runner.run(agent, input, {
      context: {
        source: "telegram",
        expectedOutcomeId: "review-interpreter",
        expectedProducer: "telegram-reviewer",
      },
      maxTurns: 1,
      signal: AbortSignal.timeout(this.runTimeoutMs),
    });
    return reviewInterpreterOutputSchema.parse(result.finalOutput);
  }

  async runDirectRequestInterpreter(
    agent: Agent<CrmRunState, typeof directRequestInterpretationSchema>,
    input: string,
    request: Pick<
      DirectRequestInterpretationInput,
      "channel" | "requesterId"
    >,
  ): Promise<DirectRequestInterpretation> {
    const result = await this.runner.run(agent, input, {
      context: {
        source: request.channel,
        expectedOutcomeId: "direct-request-interpreter",
        expectedProducer: request.requesterId,
      },
      maxTurns: this.maxTurns,
      signal: AbortSignal.timeout(this.runTimeoutMs),
    });
    return directRequestInterpretationSchema.parse(result.finalOutput);
  }

  async close(): Promise<void> {
    await this.provider.close();
  }
}

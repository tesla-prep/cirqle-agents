import {
  OpenAIProvider,
  Runner,
  type Agent,
  type RunContext,
} from "@openai/agents";

import type { CrmAgentConfiguration } from "./config.js";
import type { ConversationOutcome, CrmResult } from "./contracts.js";
import {
  MODEL_HUBSPOT_OUTCOME_TOOL_NAME,
  parseHubSpotToolOutput,
  requireBoundHubSpotToolArguments,
} from "./hubspot-mcp.js";

type RunSource = "approved_agent" | "telegram";
export type CrmRunState = {
  source: RunSource;
  expectedOutcomeId: string;
  expectedProducer: string;
  expectedOutcome?: ConversationOutcome;
  result?: CrmResult;
  evidenceError?: "tool_arguments_mismatch";
};

type CrmRunOptions = Pick<
  CrmRunState,
  "source" | "expectedOutcomeId" | "expectedProducer" | "expectedOutcome"
>;

export type CrmRunResult =
  | { kind: "terminal"; result: CrmResult }
  | { kind: "clarification"; question: string }
  | { kind: "conversation"; message: string };

class CrmRunEvidenceError extends Error {
  constructor(
    readonly code:
      | "tool_arguments_mismatch"
      | "tool_missing"
      | "invalid_clarification",
  ) {
    super(`CRM run evidence gate rejected the run: ${code}.`);
    this.name = "CrmRunEvidenceError";
  }
}

function isHubSpotTool(name: string): boolean {
  return name === MODEL_HUBSPOT_OUTCOME_TOOL_NAME;
}

export function parseTelegramModelOutput(
  finalOutput: string,
): Extract<CrmRunResult, { kind: "clarification" | "conversation" }> | undefined {
  const value = finalOutput.trim();
  if (value.length === 0 || value.length > 1_000) return undefined;
  if (value.startsWith("CLARIFY: ") && value.endsWith("?")) {
    const question = value.slice("CLARIFY: ".length).trim();
    return question ? { kind: "clarification", question } : undefined;
  }
  if (value.startsWith("CHAT: ")) {
    const message = value.slice("CHAT: ".length).trim();
    return message ? { kind: "conversation", message } : undefined;
  }
  return undefined;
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
      },
    );
  }

  async run(
    agent: Agent<CrmRunState>,
    input: string,
    options: CrmRunOptions,
  ): Promise<CrmRunResult> {
    const state: CrmRunState = { ...options };
    const run = await this.runner.run(agent, input, {
      context: state,
      maxTurns: this.maxTurns,
      signal: AbortSignal.timeout(this.runTimeoutMs),
    });
    if (state.evidenceError) throw new CrmRunEvidenceError(state.evidenceError);
    if (state.result) return { kind: "terminal", result: state.result };
    if (options.source === "telegram") {
      if (typeof run.finalOutput !== "string") {
        throw new CrmRunEvidenceError("invalid_clarification");
      }
      const response = parseTelegramModelOutput(run.finalOutput);
      if (response) return response;
      throw new CrmRunEvidenceError("invalid_clarification");
    }
    throw new CrmRunEvidenceError("tool_missing");
  }

  async close(): Promise<void> {
    await this.provider.close();
  }
}

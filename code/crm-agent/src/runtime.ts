import {
  OpenAIProvider,
  Runner,
  type Agent,
  type RunContext,
} from "@openai/agents";

import type { CrmAgentConfiguration } from "./config.js";
import type { CrmResult } from "./contracts.js";
import {
  MODEL_HUBSPOT_OUTCOME_TOOL_NAME,
  parseHubSpotToolOutput,
} from "./hubspot-mcp.js";

type RunSource = "approved_agent" | "telegram";
type RunState = { source: RunSource; result?: CrmResult };

export type CrmRunResult =
  | { kind: "terminal"; result: CrmResult }
  | { kind: "clarification"; question: string };

class CrmRunEvidenceError extends Error {
  constructor(readonly code: "tool_missing" | "invalid_clarification") {
    super(`CRM run evidence gate rejected the run: ${code}.`);
    this.name = "CrmRunEvidenceError";
  }
}

function isHubSpotTool(name: string): boolean {
  return name === MODEL_HUBSPOT_OUTCOME_TOOL_NAME;
}

function clarification(finalOutput: unknown): string | undefined {
  if (typeof finalOutput !== "string") return undefined;
  const value = finalOutput.trim();
  if (
    !value.startsWith("CLARIFY: ") ||
    value.length > 1_000 ||
    !value.endsWith("?")
  ) {
    return undefined;
  }
  const question = value.slice("CLARIFY: ".length).trim();
  return question || undefined;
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
      (context: RunContext<RunState>, _agent, tool, output) => {
        if (isHubSpotTool(tool.name)) {
          context.context.result = parseHubSpotToolOutput(output);
        }
      },
    );
  }

  async run(
    agent: Agent<unknown>,
    input: string,
    source: RunSource,
  ): Promise<CrmRunResult> {
    const state: RunState = { source };
    const run = await this.runner.run(agent, input, {
      context: state,
      maxTurns: this.maxTurns,
      signal: AbortSignal.timeout(this.runTimeoutMs),
    });
    if (state.result) return { kind: "terminal", result: state.result };
    if (source === "telegram") {
      const question = clarification(run.finalOutput);
      if (question) return { kind: "clarification", question };
      throw new CrmRunEvidenceError("invalid_clarification");
    }
    throw new CrmRunEvidenceError("tool_missing");
  }

  async close(): Promise<void> {
    await this.provider.close();
  }
}

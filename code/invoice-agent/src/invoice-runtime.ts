import {
  OpenAIProvider,
  Runner,
  type Agent,
  type RunContext,
} from "@openai/agents";

import type { InvoiceAgentConfiguration } from "./config.js";
import {
  analyzeInvoiceResultSchema,
  invoiceAgentFinalOutputSchema,
  type AnalyzeInvoiceResult,
} from "./invoice-domain.js";
import { parseAnalyzeInvoiceToolOutput } from "./mcp-clients.js";

interface ObservedToolCall {
  callId: string;
  name: string;
  durationMs: number;
  status: "completed";
}

interface AnalyzerEvidence {
  callId: string;
  result: AnalyzeInvoiceResult;
}

interface InvoiceRunState {
  inputRevisionId: string;
  toolStartedAt: Map<string, number>;
  toolCalls: ObservedToolCall[];
  analyzerEvidence?: AnalyzerEvidence;
}

export interface ValidatedInvoiceRun {
  result: AnalyzeInvoiceResult;
  analyzerCallId: string;
  toolCalls: readonly ObservedToolCall[];
}

export class InvoiceEvidenceError extends Error {
  readonly code:
    | "analyzer_missing"
    | "final_mismatch"
    | "invalid_final"
    | "stale_revision";

  constructor(
    code:
      | "analyzer_missing"
      | "final_mismatch"
      | "invalid_final"
      | "stale_revision",
  ) {
    super(`Invoice evidence gate rejected the run: ${code}.`);
    this.name = "InvoiceEvidenceError";
    this.code = code;
  }
}

type ToolObserver = (toolCall: ObservedToolCall) => void;

function toolCallId(details: { toolCall: object }): string | undefined {
  if (
    "callId" in details.toolCall &&
    typeof details.toolCall.callId === "string"
  ) {
    return details.toolCall.callId;
  }
  return undefined;
}

function isAnalyzeInvoiceTool(toolName: string): boolean {
  return toolName === "mcp_invoice__analyze_invoice";
}

function validateFinalEvidence(
  state: InvoiceRunState,
  finalOutput: unknown,
): ValidatedInvoiceRun {
  let finalResult: AnalyzeInvoiceResult;

  try {
    finalResult = invoiceAgentFinalOutputSchema.parse(finalOutput).result;
  } catch {
    throw new InvoiceEvidenceError("invalid_final");
  }

  const evidence = state.analyzerEvidence;
  if (!evidence) {
    throw new InvoiceEvidenceError("analyzer_missing");
  }
  if (
    evidence.result.inputRevisionId !== state.inputRevisionId ||
    finalResult.inputRevisionId !== state.inputRevisionId
  ) {
    throw new InvoiceEvidenceError("stale_revision");
  }
  if (
    JSON.stringify(analyzeInvoiceResultSchema.parse(finalResult)) !==
    JSON.stringify(evidence.result)
  ) {
    throw new InvoiceEvidenceError("final_mismatch");
  }

  return {
    result: evidence.result,
    analyzerCallId: evidence.callId,
    toolCalls: state.toolCalls,
  };
}

export class InvoiceAgentRuntime {
  private readonly modelProvider: OpenAIProvider;
  private readonly runner: Runner;
  private readonly maxTurns: number;
  private readonly runTimeoutMs: number;

  constructor(
    configuration: InvoiceAgentConfiguration,
    observeTool?: ToolObserver,
  ) {
    this.maxTurns = configuration.limits.maxModelTurns;
    this.runTimeoutMs = configuration.limits.runTimeoutMs;
    this.modelProvider = new OpenAIProvider({
      apiKey: configuration.gbrainModelAuthToken,
      baseURL: configuration.gbrainModelBaseUrl,
      useResponses: true,
      useResponsesWebSocket: false,
    });
    this.runner = new Runner({
      modelProvider: this.modelProvider,
      tracingDisabled: true,
      traceIncludeSensitiveData: false,
      modelSettings: {
        parallelToolCalls: false,
      },
      toolNotFoundBehavior: "raise_error",
    });

    this.runner.on(
      "agent_tool_start",
      (context: RunContext<InvoiceRunState>, _agent, tool, details) => {
        const callId = toolCallId(details);
        if (callId) {
          context.context.toolStartedAt.set(callId, Date.now());
        }
        void tool;
      },
    );
    this.runner.on(
      "agent_tool_end",
      (context: RunContext<InvoiceRunState>, _agent, tool, output, details) => {
        const callId = toolCallId(details);
        if (!callId) {
          return;
        }

        const startedAt = context.context.toolStartedAt.get(callId) ?? Date.now();
        const observedCall: ObservedToolCall = {
          callId,
          name: tool.name,
          durationMs: Math.max(0, Date.now() - startedAt),
          status: "completed",
        };
        context.context.toolCalls.push(observedCall);
        observeTool?.(observedCall);

        if (isAnalyzeInvoiceTool(tool.name)) {
          context.context.analyzerEvidence = {
            callId,
            result: parseAnalyzeInvoiceToolOutput(
              output,
              context.context.inputRevisionId,
            ),
          };
        }
      },
    );
  }

  async close(): Promise<void> {
    await this.modelProvider.close();
  }

  async run(
    agent: Agent<unknown, typeof invoiceAgentFinalOutputSchema>,
    serializedInput: string,
    inputRevisionId: string,
    signal?: AbortSignal,
  ): Promise<ValidatedInvoiceRun> {
    const state: InvoiceRunState = {
      inputRevisionId,
      toolStartedAt: new Map(),
      toolCalls: [],
    };
    const timeoutSignal = AbortSignal.timeout(this.runTimeoutMs);
    const runSignal = signal
      ? AbortSignal.any([signal, timeoutSignal])
      : timeoutSignal;
    const result = await this.runner.run(agent, serializedInput, {
      context: state,
      maxTurns: this.maxTurns,
      signal: runSignal,
    });

    return validateFinalEvidence(state, result.finalOutput);
  }
}

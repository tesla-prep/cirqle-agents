import { OpenAIProvider, Runner, type Agent } from "@openai/agents";

import type { InvoiceIngressConfiguration } from "./config.js";
import type {
  InvoiceFrontDoorContext,
  InvoiceRunStartOutcome,
} from "./invoice-conversation-agent.js";
import { getSafeErrorName } from "./safe-error-name.js";

const MAX_REPLY_CHARACTERS = 1_000;

export type InvoiceFrontDoorResult =
  | { kind: "started"; outcome: InvoiceRunStartOutcome; message?: string }
  | { kind: "chat"; message: string }
  // The model neither acted nor spoke, or the run itself failed. The caller
  // starts the invoice run, which is what the ingress did before the front door
  // existed, so a broken model can never cost the user an invoice.
  | { kind: "unhandled" };

// A reply is bounded, never dropped. Dropping a long one would fall through to
// unhandled, which starts an invoice run — so a wordy answer to "hello" would
// recreate exactly the bug the front door exists to remove.
function replyText(finalOutput: unknown): string | undefined {
  if (typeof finalOutput !== "string") {
    return undefined;
  }
  const value = finalOutput.trim();
  if (!value) {
    return undefined;
  }
  return value.length <= MAX_REPLY_CHARACTERS
    ? value
    : `${value.slice(0, MAX_REPLY_CHARACTERS - 1)}…`;
}

export class InvoiceConversationRuntime {
  private readonly provider: OpenAIProvider;
  private readonly runner: Runner;
  private readonly agent: Agent<InvoiceFrontDoorContext>;
  private readonly maxTurns: number;
  private readonly timeoutMs: number;

  constructor(
    configuration: InvoiceIngressConfiguration,
    agent: Agent<InvoiceFrontDoorContext>,
  ) {
    this.agent = agent;
    this.maxTurns = configuration.limits.conversationMaxTurns;
    this.timeoutMs = configuration.limits.conversationTimeoutMs;
    this.provider = new OpenAIProvider({
      apiKey: configuration.gbrainModelAuthToken,
      baseURL: configuration.gbrainModelBaseUrl,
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
  }

  async handle(
    text: string,
    startInvoiceRun: () => Promise<InvoiceRunStartOutcome>,
  ): Promise<InvoiceFrontDoorResult> {
    const context: InvoiceFrontDoorContext = { startInvoiceRun };
    let finalOutput: unknown;
    try {
      const run = await this.runner.run(this.agent, text, {
        context,
        maxTurns: this.maxTurns,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      finalOutput = run.finalOutput;
    } catch (error) {
      // The run already started before the model failed, so report it as such
      // rather than letting the caller start a second one.
      if (context.outcome) {
        return { kind: "started", outcome: context.outcome };
      }
      console.error("invoice_front_door_failed", {
        errorName: getSafeErrorName(error),
      });
      return { kind: "unhandled" };
    }

    if (context.failure !== undefined) {
      throw context.failure;
    }
    if (context.outcome) {
      const message = replyText(finalOutput);
      return {
        kind: "started",
        outcome: context.outcome,
        ...(message ? { message } : {}),
      };
    }
    const message = replyText(finalOutput);
    return message ? { kind: "chat", message } : { kind: "unhandled" };
  }

  async close(): Promise<void> {
    await this.provider.close();
  }
}

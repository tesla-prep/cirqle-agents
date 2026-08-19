import { Agent, OpenAIProvider, Runner } from "@openai/agents";
import type { z } from "zod";

import type { CustomerFacingConfiguration } from "./config.js";

type StatelessAgentState = Record<never, never>;

/** An agent with no tools whose every answer is a schema-validated object. */
export type StructuredAgent<Output extends z.ZodObject<z.ZodRawShape>> = {
  readonly agent: Agent<StatelessAgentState, Output>;
  readonly schema: Output;
};

/**
 * The single connection this process opens to the model gateway. Every agent
 * shares it, so model access stays one configured route rather than one per
 * caller.
 */
export class ModelRuntime {
  private readonly provider: OpenAIProvider;
  private readonly runner: Runner;
  private readonly modelName: string;
  private readonly timeoutMs: number;
  private readonly maxTurns: number;

  constructor(configuration: CustomerFacingConfiguration) {
    this.modelName = configuration.model.name;
    this.timeoutMs = configuration.limits.modelTimeoutMs;
    this.maxTurns = configuration.limits.maxModelTurns;
    this.provider = new OpenAIProvider({
      apiKey: configuration.model.authToken,
      baseURL: configuration.model.baseUrl,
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

  createAgent<Output extends z.ZodObject<z.ZodRawShape>>(input: {
    name: string;
    instructions: string;
    outputType: Output;
  }): StructuredAgent<Output> {
    return {
      agent: new Agent<StatelessAgentState, Output>({
        name: input.name,
        instructions: input.instructions,
        model: this.modelName,
        modelSettings: { toolChoice: "none", parallelToolCalls: false },
        outputType: input.outputType,
      }),
      schema: input.outputType,
    };
  }

  async run<Output extends z.ZodObject<z.ZodRawShape>>(
    structured: StructuredAgent<Output>,
    payload: unknown,
  ): Promise<z.infer<Output>> {
    const result = await this.runner.run(
      structured.agent,
      JSON.stringify(payload),
      {
        context: {},
        maxTurns: this.maxTurns,
        signal: AbortSignal.timeout(this.timeoutMs),
      },
    );
    return structured.schema.parse(result.finalOutput) as z.infer<Output>;
  }

  async close(): Promise<void> {
    await this.provider.close();
  }
}

import { isDeepStrictEqual } from "node:util";

import {
  connectMcpServers,
  MCPServerStreamableHttp,
  type MCPServer,
  type MCPServers,
} from "@openai/agents";
import { z } from "zod";

import type { CrmAgentConfiguration } from "./config.js";
import {
  conversationOutcomeSchema,
  crmResultSchema,
  type ConversationOutcome,
  type CrmResult,
} from "./contracts.js";
import { createClientCredentialsProvider } from "./oauth-client-credentials.js";
import type { CrmRunState } from "./runtime.js";

const HUBSPOT_OUTCOME_TOOL_NAME =
  "record_hubspot_conversation_outcome";
export const MODEL_HUBSPOT_OUTCOME_TOOL_NAME =
  "mcp_hubspot__record_hubspot_conversation_outcome";

type ToolDefinition = Awaited<
  ReturnType<MCPServerStreamableHttp["listTools"]>
>[number];

class HubSpotMcpError extends Error {
  constructor(
    readonly code: "binding" | "connect" | "contract" | "invalid_output",
  ) {
    super(`HubSpot MCP integration failed: ${code}.`);
    this.name = "HubSpotMcpError";
  }
}

export function requireBoundHubSpotToolArguments(
  state: CrmRunState,
  rawArguments: unknown,
): ConversationOutcome {
  try {
    const parsedArguments =
      typeof rawArguments === "string"
        ? (JSON.parse(rawArguments) as unknown)
        : rawArguments;
    const outcome = conversationOutcomeSchema.parse(parsedArguments);
    if (
      outcome.outcomeId !== state.expectedOutcomeId ||
      outcome.producer !== state.expectedProducer ||
      (state.expectedOutcome !== undefined &&
        !isDeepStrictEqual(outcome, state.expectedOutcome))
    ) {
      throw new HubSpotMcpError("binding");
    }
    return outcome;
  } catch (error) {
    if (error instanceof HubSpotMcpError) throw error;
    throw new HubSpotMcpError("binding");
  }
}

function canonicalJson(value: unknown): string {
  const canonicalize = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(canonicalize);
    if (typeof input !== "object" || input === null) return input;
    return Object.fromEntries(
      Object.entries(input)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, canonicalize(item)]),
    );
  };
  return JSON.stringify(canonicalize(value));
}

function requireExactOutcomeContract(tools: ToolDefinition[]): void {
  const tool = tools.find(candidate => candidate.name === HUBSPOT_OUTCOME_TOOL_NAME);
  const expectedSchema = z.toJSONSchema(conversationOutcomeSchema, {
    target: "draft-7",
  });
  if (
    tools.length !== 1 ||
    !tool ||
    canonicalJson(tool.inputSchema) !== canonicalJson(expectedSchema)
  ) {
    throw new HubSpotMcpError("contract");
  }
}

function unwrapToolOutput(rawOutput: string): unknown {
  const parsed: unknown = JSON.parse(rawOutput);
  if (
    typeof parsed === "object" &&
    parsed !== null &&
    "type" in parsed &&
    parsed.type === "text" &&
    "text" in parsed &&
    typeof parsed.text === "string"
  ) {
    return JSON.parse(parsed.text);
  }
  return parsed;
}

export function parseHubSpotToolOutput(rawOutput: string): CrmResult {
  try {
    return crmResultSchema.parse(unwrapToolOutput(rawOutput));
  } catch {
    throw new HubSpotMcpError("invalid_output");
  }
}

export class HubSpotMcpConnection {
  readonly server: MCPServerStreamableHttp;
  private managedServers: MCPServers | undefined;
  private readonly timeoutMs: number;

  constructor(configuration: CrmAgentConfiguration) {
    this.timeoutMs = configuration.limits.mcpTimeoutMs;
    this.server = new MCPServerStreamableHttp({
      name: "hubspot",
      url: configuration.hubSpotMcpUrl,
      cacheToolsList: true,
      timeout: this.timeoutMs,
      authProvider: createClientCredentialsProvider({
        clientId: configuration.hubSpotMcpClientId,
        clientSecret: configuration.hubSpotMcpClientSecret,
        clientName: "cirqle-crm-agent-hubspot",
        scope: "hubspot.crm.update",
      }),
      toolFilter: { allowedToolNames: [HUBSPOT_OUTCOME_TOOL_NAME] },
      toolMetaResolver: ({ runContext, toolName, arguments: toolArguments }) => {
        if (toolName !== HUBSPOT_OUTCOME_TOOL_NAME) {
          throw new HubSpotMcpError("binding");
        }
        requireBoundHubSpotToolArguments(
          runContext.context as CrmRunState,
          toolArguments,
        );
        return undefined;
      },
      useStructuredContent: false,
      errorFunction: null,
    });
  }

  get servers(): MCPServer[] {
    return [this.server];
  }

  async connectAndPreflight(): Promise<void> {
    try {
      this.managedServers = await connectMcpServers(this.servers, {
        connectTimeoutMs: this.timeoutMs,
        closeTimeoutMs: this.timeoutMs,
        connectInParallel: true,
        strict: true,
      });
      requireExactOutcomeContract(await this.server.listTools());
    } catch (error) {
      await this.close();
      if (error instanceof HubSpotMcpError) throw error;
      throw new HubSpotMcpError("connect");
    }
  }

  async close(): Promise<void> {
    const managedServers = this.managedServers;
    this.managedServers = undefined;
    if (managedServers) await managedServers.close().catch(() => undefined);
  }
}

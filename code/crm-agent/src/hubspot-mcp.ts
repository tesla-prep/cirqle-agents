import { isDeepStrictEqual } from "node:util";

import {
  conversationOutcomeSchema,
  crmResultSchema,
  type ConversationOutcome,
  type CrmResult,
} from "./contracts.js";
import type { CrmRunState } from "./runtime.js";

export const MODEL_HUBSPOT_OUTCOME_TOOL_NAME =
  "mcp_hubspot__record_hubspot_conversation_outcome";

type JsonPrimitive = string | number | boolean | null;
type JsonObject = { [key: string]: JsonValue };
type JsonValue = JsonPrimitive | JsonValue[] | JsonObject;

class HubSpotMcpError extends Error {
  constructor(
    readonly code: "binding" | "connect" | "contract" | "invalid_output",
  ) {
    super(`HubSpot MCP integration failed: ${code}.`);
    this.name = "HubSpotMcpError";
  }
}

function parseJsonValue(raw: string): JsonValue {
  return JSON.parse(raw) as JsonValue;
}

export function requireBoundHubSpotToolArguments(
  state: CrmRunState,
  rawArguments: string | object | null,
): ConversationOutcome {
  try {
    const parsedArguments =
      typeof rawArguments === "string"
        ? parseJsonValue(rawArguments)
        : rawArguments;
    const outcome = conversationOutcomeSchema.parse(parsedArguments);
    if (
      state.source !== "approved_agent" ||
      state.expectedOutcome === undefined ||
      outcome.outcomeId !== state.expectedOutcomeId ||
      outcome.producer !== state.expectedProducer ||
      !isDeepStrictEqual(outcome, state.expectedOutcome)
    ) {
      throw new HubSpotMcpError("binding");
    }
    return outcome;
  } catch (error) {
    if (error instanceof HubSpotMcpError) throw error;
    throw new HubSpotMcpError("binding");
  }
}

function unwrapToolOutput(rawOutput: string): JsonValue {
  const parsed = parseJsonValue(rawOutput);
  if (
    typeof parsed === "object" &&
    parsed !== null &&
    !Array.isArray(parsed) &&
    parsed.type === "text" &&
    typeof parsed.text === "string"
  ) {
    return parseJsonValue(parsed.text);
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

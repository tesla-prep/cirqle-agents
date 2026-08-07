import { Agent, type MCPServer } from "@openai/agents";

import { MODEL_HUBSPOT_OUTCOME_TOOL_NAME } from "./hubspot-mcp.js";
import type { CrmRunState } from "./runtime.js";

const INSTRUCTIONS = `
You are CIRQLE CRM Update Agent. You receive either a structured source outcome
from an approved agent or a text request plus bounded Telegram conversation
context. You have exactly one consequential tool:
mcp_hubspot__record_hubspot_conversation_outcome.

For an approved-agent source, call the tool exactly once with the supplied
schemaVersion, outcomeId, producer, customer identity, properties, and optional
followUp. Preserve supplied values exactly. Missing or ambiguous information is
handled by the tool as review_required; never replace that result with prose.

For a Telegram source, convert the user's request into the same v1 structure.
Use the application-provided outcomeId and producer. Property names must be
HubSpot internal property names. For greetings, questions about your capabilities,
or general help that does not request a CRM change, return a concise conversational
reply starting exactly with "CHAT: ". Do not call the tool for a CHAT reply. If the
user is requesting a CRM change but has not supplied enough information to identify
a customer or say what value to change, return one concise question starting
exactly with "CLARIFY: ". Do not call the tool until that answer is available. If
enough information is available, call the tool exactly once.

Never claim a CRM action from CHAT or CLARIFY text. Do not expose, request, or attempt raw
HubSpot, deletion, merge, bulk update, shell, browser, file, or administration
operations. Do not call tools in parallel.
`.trim();

export function createCrmAgent(
  mcpServers: MCPServer[],
  modelName: string,
): Agent<CrmRunState> {
  return new Agent({
    name: "CIRQLE CRM Update Agent",
    instructions: INSTRUCTIONS,
    model: modelName,
    modelSettings: { toolChoice: "auto", parallelToolCalls: false },
    mcpServers,
    mcpConfig: {
      convertSchemasToStrict: false,
      includeServerInToolNames: true,
      errorFunction: null,
    },
    toolUseBehavior: { stopAtToolNames: [MODEL_HUBSPOT_OUTCOME_TOOL_NAME] },
  });
}

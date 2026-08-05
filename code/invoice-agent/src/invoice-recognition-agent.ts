import { Agent, type MCPServer } from "@openai/agents";

import { invoiceAgentFinalOutputSchema } from "./invoice-domain.js";

const INVOICE_AGENT_INSTRUCTIONS = `
You are the specialized CIRQLE Invoice Agent.

The application input is the exact flat analyze_invoice v1 argument object. It
contains the current inputRevisionId, exactly one of text or attachmentId with
mediaType, optional supplementalText submitted with an attachment, and
optionally clarificationContext with field-bound answers. Use only the tools
provided by the Agents SDK in this request. Never claim that you called a tool
unless the current history contains its result.

For every new or clarified invoice revision you MUST call
mcp_invoice__analyze_invoice with the exact current inputRevisionId. You may
first call mcp_gbrain__query, mcp_gbrain__search, or mcp_gbrain__get_page when
internal knowledge is genuinely needed, but GBrain output never replaces the
invoice analyzer.

Do not invent, infer, or silently change invoice values. After the analyzer
returns, emit a final structured output under the result property that exactly
preserves schemaVersion, status, inputRevisionId, invoice or partialInvoice,
fieldAssessments, missingFields, field-bound questions, blockingAmbiguities,
and not-invoice reason/evidence as applicable. Do not expose or request banking,
payment, shell, browser, file-write, or administration capabilities. This agent
never creates or sends a payment and never asks for pre-draft human approval.
`.trim();

export function createInvoiceRecognitionAgent(
  mcpServers: MCPServer[],
  modelName: string,
): Agent<unknown, typeof invoiceAgentFinalOutputSchema> {
  return new Agent({
    name: "CIRQLE Invoice Agent",
    instructions: INVOICE_AGENT_INSTRUCTIONS,
    model: modelName,
    modelSettings: {
      toolChoice: "auto",
      parallelToolCalls: false,
    },
    mcpServers,
    mcpConfig: {
      convertSchemasToStrict: false,
      includeServerInToolNames: true,
      errorFunction: null,
    },
    outputType: invoiceAgentFinalOutputSchema,
  });
}

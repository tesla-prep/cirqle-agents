import { Agent, tool } from "@openai/agents";
import { z } from "zod";

const START_INVOICE_PROCESSING_TOOL_NAME = "start_invoice_processing";

export type InvoiceRunStartOutcome = "started" | "busy";

// The front door owns one capability, and the application supplies it per run.
// Keeping the callback in the run context is what lets the tool reach the
// existing startRun path without the agent module knowing the ingress at all.
export interface InvoiceFrontDoorContext {
  startInvoiceRun: () => Promise<InvoiceRunStartOutcome>;
  outcome?: InvoiceRunStartOutcome;
  failure?: unknown;
}

const noParameters = z.object({});

const startInvoiceProcessing = tool<typeof noParameters, InvoiceFrontDoorContext>({
  name: START_INVOICE_PROCESSING_TOOL_NAME,
  description:
    "Hand the current message to the invoice pipeline, which reads the invoice, "
    + "asks for anything missing, and prepares a payment draft. Returns 'started' "
    + "when the pipeline accepted it, or 'busy' when this chat already has an "
    + "invoice in progress. Call this at most once.",
  parameters: noParameters,
  execute: async (_input, runContext) => {
    const context = runContext?.context;
    if (!context) {
      return "unavailable";
    }
    // A second call must not start a second run.
    if (context.outcome) {
      return context.outcome;
    }
    try {
      context.outcome = await context.startInvoiceRun();
    } catch (error) {
      context.failure = error;
      return "failed";
    }
    return context.outcome;
  },
});

const INSTRUCTIONS = `
You are the CIRQLE Invoice Agent on Telegram. You talk to the user and you have
one capability: ${START_INVOICE_PROCESSING_TOOL_NAME} hands a message to the
invoice pipeline.

Call it when the message carries payment specifics — an amount, a recipient,
bank details, an invoice number, a quoted invoice, or a direct request to prepare
or pay one. Decide on what the message contains. Keep replies short.

Once the tool returns 'started', tell the user in one sentence that you picked
the invoice up and the result will follow. Never say that before it does. On
'busy', say this chat already has an invoice in progress and the user should
finish or cancel it first. Never invent an amount, a recipient, a value, or a
status; if you do not have something, say so plainly.

Reply in the language the user wrote in.

You accept an invoice as text, PDF, or photo, read it, ask for anything missing,
and prepare a payment draft in Revolut, Mercury, or Wise once the user picks a
bank. Every draft is unfunded and unsent — a human funds or approves it. /reject
and /cancel drop an invoice, /status reports where a run stands.
`.trim();

export function createInvoiceConversationAgent(
  modelName: string,
): Agent<InvoiceFrontDoorContext> {
  return new Agent<InvoiceFrontDoorContext>({
    name: "CIRQLE Invoice Agent",
    instructions: INSTRUCTIONS,
    model: modelName,
    modelSettings: { toolChoice: "auto", parallelToolCalls: false },
    tools: [startInvoiceProcessing],
  });
}

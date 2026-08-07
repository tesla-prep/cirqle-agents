import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import type { InvoiceMcpIngressConfiguration } from "../config.js";
import { paymentDraftProviderSchema } from "../payment-draft-domain.js";
import {
  InvoiceMcpError,
  type InvoiceMcpApplication,
} from "./invoice-mcp-application.js";

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

const runIdArgument = z
  .string()
  .min(1)
  .max(200)
  .describe("The runId returned by submit_invoice.");

const mediaTypeArgument = z
  .enum(["application/pdf", "image/jpeg", "image/png", "image/webp"])
  .describe("Required with attachmentBase64 and must match the real bytes.");

function reply(payload: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(payload) }] };
}

function failure(error: unknown): CallToolResult {
  const failed =
    error instanceof InvoiceMcpError
      ? { error: error.code, message: error.message }
      : { error: "unavailable", message: "The invoice service failed." };
  return {
    content: [{ type: "text", text: JSON.stringify(failed) }],
    isError: true,
  };
}

function decodeAttachment(
  attachmentBase64: string,
  maxBytes: number,
): Buffer {
  const encoded = attachmentBase64.replace(/\s+/g, "");
  if (!BASE64_PATTERN.test(encoded)) {
    throw new InvoiceMcpError(
      "invalid_input",
      "attachmentBase64 is not valid base64.",
    );
  }
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.byteLength === 0) {
    throw new InvoiceMcpError("invalid_input", "attachmentBase64 is empty.");
  }
  if (bytes.byteLength > maxBytes) {
    throw new InvoiceMcpError(
      "invalid_input",
      `The attachment exceeds ${maxBytes} bytes. Send the invoice as text instead.`,
    );
  }
  return bytes;
}

/**
 * One server per authenticated request, with the caller's actor ID closed over,
 * so a tool argument can never name a different owner than the bearer token.
 */
export function createInvoiceMcpServer(options: {
  application: InvoiceMcpApplication;
  configuration: InvoiceMcpIngressConfiguration;
  actorId: string;
}): McpServer {
  const { application, actorId } = options;
  const server = new McpServer(
    { name: "cirqle-invoice", version: "1" },
    {
      instructions: [
        "Drives the CIRQLE Invoice Agent, which analyses one supplier invoice",
        "and creates a payment draft in Revolut, Mercury, or Wise. It never",
        "sends, funds, approves, or schedules a payment.",
        "",
        "Start with submit_invoice, then call get_invoice_status with",
        "waitForChangeMs until nextAction is no longer `wait`. Relay the",
        "`messages` field to the user verbatim: it is the agent's own review,",
        "question, or receipt. Answer `clarify` with",
        "answer_invoice_clarification and `choose_provider` with",
        "choose_invoice_payment_provider.",
        "",
        "Naming a bank is the approval step. Do not choose one on the user's",
        "behalf; ask which bank they want.",
      ].join("\n"),
    },
  );

  server.registerTool(
    "submit_invoice",
    {
      title: "Submit an invoice for analysis",
      description: [
        "Starts one invoice run. Supply exactly one of text or",
        "attachmentBase64. The run is asynchronous: this returns a runId",
        "immediately and analysis usually takes 30-120 seconds, so follow it",
        "with get_invoice_status.",
        "Only pass provider when the user already named the bank, because",
        "naming a bank approves the draft and skips the confirmation step.",
      ].join(" "),
      inputSchema: {
        text: z
          .string()
          .min(1)
          .max(100_000)
          .optional()
          .describe("The invoice as text."),
        attachmentBase64: z
          .string()
          .min(1)
          .optional()
          .describe(
            "A PDF or image of the invoice, base64-encoded. Small files only; large ones flood your own context.",
          ),
        mediaType: mediaTypeArgument.optional(),
        supplementalText: z
          .string()
          .min(1)
          .max(20_000)
          .optional()
          .describe("Anything the user said alongside an attachment."),
        provider: paymentDraftProviderSchema
          .optional()
          .describe("The bank to draft in, only if the user already named it."),
      },
    },
    async (args) => {
      try {
        if ((args.text === undefined) === (args.attachmentBase64 === undefined)) {
          throw new InvoiceMcpError(
            "invalid_input",
            "Supply exactly one of text or attachmentBase64.",
          );
        }
        if (args.attachmentBase64 !== undefined && args.mediaType === undefined) {
          throw new InvoiceMcpError(
            "invalid_input",
            "mediaType is required with attachmentBase64.",
          );
        }
        return reply(
          await application.submitInvoice({
            actorId,
            ...(args.text === undefined ? {} : { text: args.text }),
            ...(args.attachmentBase64 === undefined || args.mediaType === undefined
              ? {}
              : {
                  attachment: {
                    mediaType: args.mediaType,
                    bytes: decodeAttachment(
                      args.attachmentBase64,
                      options.configuration.limits.maxAttachmentBytes,
                    ),
                  },
                }),
            ...(args.supplementalText === undefined
              ? {}
              : { supplementalText: args.supplementalText }),
            ...(args.provider === undefined ? {} : { provider: args.provider }),
          }),
        );
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "get_invoice_status",
    {
      title: "Read an invoice run",
      description: [
        "Returns the run state, what the agent needs next, and every message",
        "it has produced. Pass waitForChangeMs to block until the run needs",
        "you again instead of polling in a loop.",
        "Omit runId to read whichever run is still open for this caller, which",
        "is how to recover a runId you no longer have. A response of",
        '{"runId":null} means nothing is open.',
        "nextAction is one of: wait, clarify, choose_provider,",
        "draft_in_progress, operator, none.",
      ].join(" "),
      inputSchema: {
        runId: runIdArgument.optional(),
        waitForChangeMs: z
          .number()
          .int()
          .min(0)
          .max(25_000)
          .optional()
          .describe("How long to wait for the run to need you. Use 25000."),
      },
    },
    async (args) => {
      try {
        return reply(
          await application.readRun({
            actorId,
            ...(args.runId === undefined ? {} : { runId: args.runId }),
            ...(args.waitForChangeMs === undefined
              ? {}
              : { waitForChangeMs: args.waitForChangeMs }),
          }),
        );
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "answer_invoice_clarification",
    {
      title: "Answer the agent's question",
      description:
        "Answers the question in the latest message while nextAction is `clarify`. This creates a new revision and re-runs analysis.",
      inputSchema: {
        runId: runIdArgument,
        text: z
          .string()
          .min(1)
          .max(5_000)
          .describe("The user's answer, in their own words."),
      },
    },
    async (args) => {
      try {
        return reply(
          await application.answerClarification({
            actorId,
            runId: args.runId,
            text: args.text,
          }),
        );
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "choose_invoice_payment_provider",
    {
      title: "Choose the bank and approve the draft",
      description: [
        "Selects the bank while nextAction is `choose_provider`. This is the",
        "approval step: the draft is created straight after. Only call it with",
        "a bank the user named.",
      ].join(" "),
      inputSchema: {
        runId: runIdArgument,
        provider: paymentDraftProviderSchema.describe(
          "The bank the user chose.",
        ),
      },
    },
    async (args) => {
      try {
        return reply(
          await application.choosePaymentProvider({
            actorId,
            runId: args.runId,
            provider: args.provider,
          }),
        );
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "cancel_invoice",
    {
      title: "Cancel an invoice run",
      description:
        "Cancels a run that has not started creating a draft. Once nextAction is `draft_in_progress` the run cannot be cancelled, because a bank side effect may already have happened.",
      inputSchema: { runId: runIdArgument },
    },
    async (args) => {
      try {
        return reply(
          await application.cancelRun({ actorId, runId: args.runId }),
        );
      } catch (error) {
        return failure(error);
      }
    },
  );

  return server;
}

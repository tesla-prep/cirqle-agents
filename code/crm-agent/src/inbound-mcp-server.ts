import type { Request, Response } from "express";
import { EmployeeMcpAccessRegistry } from "@cirqle/mcp-access-registry";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

import type { CrmApplication } from "./application.js";
import { BearerTokenAuthorization } from "./bearer-auth.js";
import type { CrmAgentConfiguration, CrmScope } from "./config.js";
import { conversationOutcomeSchema, crmQuestionSchema } from "./contracts.js";

const CRM_OUTCOME_TOOL_NAME = "record_conversation_outcome";
const CRM_QUESTION_TOOL_NAME = "ask_crm";
const CRM_UPDATE_SCOPE: CrmScope = "crm.update";
const CRM_CONVERSE_SCOPE: CrmScope = "crm.converse";

function busy() {
  return {
    isError: true,
    content: [{ type: "text" as const, text: JSON.stringify({ error: "busy" }) }],
  };
}

// One server per authenticated request, carrying only the tools that request's
// token was granted. A tool the caller cannot use is never listed, so the
// calling model does not plan around a capability it does not have.
function createServer(
  application: CrmApplication,
  clientId: string,
  scopes: readonly string[],
): McpServer {
  const server = new McpServer({ name: "cirqle-crm-agent", version: "1.0.0" });

  if (scopes.includes(CRM_UPDATE_SCOPE)) {
    server.registerTool(
      CRM_OUTCOME_TOOL_NAME,
      {
        description:
          "Submit one completed sales or support conversation outcome to CRM Update Agent.",
        inputSchema: conversationOutcomeSchema,
      },
      async input => {
        const result = await application.handleApprovedAgentOutcome(
          clientId,
          conversationOutcomeSchema.parse(input),
        );
        if (result.kind === "busy") return busy();
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result.result) }],
          structuredContent: result.result,
        };
      },
    );
  }

  if (scopes.includes(CRM_CONVERSE_SCOPE)) {
    server.registerTool(
      CRM_QUESTION_TOOL_NAME,
      {
        description: [
          "Ask CRM Update Agent to read or change HubSpot in plain language, on",
          "behalf of your user. Use it for a request that takes several HubSpot",
          "steps (pipelines, then stages, then deals) or for a change; one run",
          "can take up to ten minutes. For a single read by a known id or one",
          "search, call the HubSpot tools (hubspot__*) directly if you have",
          "them. One call is one turn and there is no session:",
          "when the answer asks for something, put your user's reply in",
          "`conversation` and call again with a new `requestId`. Repeating a",
          "`requestId` replays the first answer instead of acting twice. An",
          "answer {\"error\":\"busy\"} means that `requestId` is still being",
          "worked on: wait about a minute and call again with the same",
          "`requestId` and question to get its answer, not with a new one.",
        ].join(" "),
        inputSchema: crmQuestionSchema,
      },
      async input => {
        const result = await application.handleMcpConversation(
          clientId,
          crmQuestionSchema.parse(input),
        );
        if (result.kind === "busy") return busy();
        const payload =
          result.kind === "terminal"
            ? { status: "recorded", result: result.result }
            : { status: "answered", message: result.message };
        return {
          content: [{ type: "text" as const, text: JSON.stringify(payload) }],
        };
      },
    );
  }

  return server;
}

function methodNotAllowed(_request: Request, response: Response): void {
  response.status(405).json({
    jsonrpc: "2.0",
    error: { code: -32_000, message: "Method not allowed." },
    id: null,
  });
}

export function createCrmInboundMcpApp(
  configuration: CrmAgentConfiguration,
  application: CrmApplication,
) {
  const app = createMcpExpressApp({
    host: configuration.host,
    allowedHosts: [configuration.publicMcpUrl.hostname, configuration.host],
  });
  const employeeRegistry = new EmployeeMcpAccessRegistry({
    databaseUrl: configuration.accessRegistryDatabaseUrl,
    grant: { service: "crm", scope: "crm.converse" },
    onUnavailable: service => {
      console.error("employee_mcp_registry_lookup_failed", { service });
    },
  });
  const authorization = new BearerTokenAuthorization(
    configuration.bearerClients,
    configuration.publicMcpUrl,
    employeeRegistry,
  );

  app.post(
    "/mcp",
    // No fixed required scope: which tools exist is decided per token below.
    // No resource metadata URL either: this server hands out tokens through
    // deployment configuration, so there is no authorization server to discover.
    requireBearerAuth({ verifier: authorization }),
    async (request: Request, response: Response) => {
      const clientId = request.auth?.clientId;
      const scopes = request.auth?.scopes ?? [];
      if (!clientId || scopes.length === 0) {
        response.status(401).json({ error: "invalid_token" });
        return;
      }
      const server = createServer(application, clientId, scopes);
      const transport = new StreamableHTTPServerTransport({});
      try {
        await server.connect(transport as Transport);
        await transport.handleRequest(request, response, request.body);
      } catch {
        if (!response.headersSent) {
          response.status(500).json({
            jsonrpc: "2.0",
            error: { code: -32_603, message: "Internal server error." },
            id: null,
          });
        }
      } finally {
        await transport.close();
        await server.close();
      }
    },
  );
  app.get("/mcp", methodNotAllowed);
  app.delete("/mcp", methodNotAllowed);
  return app;
}

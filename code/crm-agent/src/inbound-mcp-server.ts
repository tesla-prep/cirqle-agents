import express, { type Request, type Response } from "express";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

import type { CrmApplication } from "./application.js";
import { ClientCredentialsAuthorization } from "./client-credentials-auth.js";
import { CRM_SCOPES, type CrmAgentConfiguration, type CrmScope } from "./config.js";
import { conversationOutcomeSchema, crmQuestionSchema } from "./contracts.js";

const CRM_OUTCOME_TOOL_NAME = "record_conversation_outcome";
const CRM_QUESTION_TOOL_NAME = "ask_crm";
const CRM_UPDATE_SCOPE: CrmScope = "crm.update";
const CRM_CONVERSE_SCOPE: CrmScope = "crm.converse";

function issuer(publicMcpUrl: URL): URL {
  return new URL("/", publicMcpUrl);
}

function resourceMetadataUrl(publicMcpUrl: URL): URL {
  return new URL("/.well-known/oauth-protected-resource/mcp", publicMcpUrl);
}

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
          "behalf of your user. One call is one turn and there is no session:",
          "when the answer asks for something, put your user's reply in",
          "`conversation` and call again with a new `requestId`. Repeating a",
          "`requestId` replays the first answer instead of acting twice.",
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
  app.use(express.urlencoded({ extended: false, limit: "8kb" }));
  const authorizationServer = issuer(configuration.publicMcpUrl);
  const tokenUrl = new URL("/oauth/token", authorizationServer);
  const metadataUrl = resourceMetadataUrl(configuration.publicMcpUrl);
  const authorization = new ClientCredentialsAuthorization(
    configuration.approvedClients,
    configuration.publicMcpUrl,
    configuration.bearerClients,
  );
  const resourceMetadata = {
    resource: configuration.publicMcpUrl.href,
    authorization_servers: [authorizationServer.href],
    scopes_supported: [...CRM_SCOPES],
    bearer_methods_supported: ["header"],
  };
  const authorizationMetadata = {
    issuer: authorizationServer.href,
    authorization_endpoint: new URL("/oauth/authorize", authorizationServer).href,
    token_endpoint: tokenUrl.href,
    response_types_supported: [],
    grant_types_supported: ["client_credentials"],
    token_endpoint_auth_methods_supported: ["client_secret_post"],
    scopes_supported: [...CRM_SCOPES],
  };

  app.get("/.well-known/oauth-protected-resource/mcp", (_request, response) => {
    response.status(200).json(resourceMetadata);
  });
  app.get("/.well-known/oauth-protected-resource", (_request, response) => {
    response.status(200).json(resourceMetadata);
  });
  app.get("/.well-known/oauth-authorization-server", (_request, response) => {
    response.status(200).json(authorizationMetadata);
  });
  app.post("/oauth/token", authorization.tokenHandler);
  app.post(
    "/mcp",
    // No fixed required scope: which tools exist is decided per token below.
    requireBearerAuth({
      verifier: authorization,
      resourceMetadataUrl: metadataUrl.href,
    }),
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

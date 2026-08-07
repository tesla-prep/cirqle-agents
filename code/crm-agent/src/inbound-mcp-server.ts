import express, { type Request, type Response } from "express";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  StreamableHTTPServerTransport,
  type StreamableHTTPServerTransportOptions,
} from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

import type { CrmApplication } from "./application.js";
import { ClientCredentialsAuthorization } from "./client-credentials-auth.js";
import type { CrmAgentConfiguration } from "./config.js";
import { conversationOutcomeSchema } from "./contracts.js";

const CRM_INBOUND_TOOL_NAME = "record_conversation_outcome";
const CRM_INBOUND_SCOPE = "crm.update";

function issuer(publicMcpUrl: URL): URL {
  return new URL("/", publicMcpUrl);
}

function resourceMetadataUrl(publicMcpUrl: URL): URL {
  return new URL("/.well-known/oauth-protected-resource/mcp", publicMcpUrl);
}

function createServer(application: CrmApplication, clientId: string): McpServer {
  const server = new McpServer({ name: "cirqle-crm-agent", version: "1.0.0" });
  server.registerTool(
    CRM_INBOUND_TOOL_NAME,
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
      if (result.kind === "busy") {
        return {
          isError: true,
          content: [{ type: "text" as const, text: JSON.stringify({ error: "busy" }) }],
        };
      }
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result.result) }],
        structuredContent: result.result,
      };
    },
  );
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
    CRM_INBOUND_SCOPE,
  );
  const resourceMetadata = {
    resource: configuration.publicMcpUrl.href,
    authorization_servers: [authorizationServer.href],
    scopes_supported: [CRM_INBOUND_SCOPE],
    bearer_methods_supported: ["header"],
  };
  const authorizationMetadata = {
    issuer: authorizationServer.href,
    authorization_endpoint: new URL("/oauth/authorize", authorizationServer).href,
    token_endpoint: tokenUrl.href,
    response_types_supported: [],
    grant_types_supported: ["client_credentials"],
    token_endpoint_auth_methods_supported: ["client_secret_post"],
    scopes_supported: [CRM_INBOUND_SCOPE],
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
    requireBearerAuth({
      verifier: authorization,
      requiredScopes: [CRM_INBOUND_SCOPE],
      resourceMetadataUrl: metadataUrl.href,
    }),
    async (request: Request, response: Response) => {
      const clientId = request.auth?.clientId;
      if (!clientId) {
        response.status(401).json({ error: "invalid_token" });
        return;
      }
      const server = createServer(application, clientId);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
      } as unknown as StreamableHTTPServerTransportOptions);
      try {
        await server.connect(transport as unknown as Transport);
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

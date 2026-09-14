import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import { EmployeeMcpAccessRegistry } from "@cirqle/mcp-access-registry";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

import type { InvoiceIngressConfiguration } from "./config.js";
import type { InvoiceMcpApplication } from "./invoice-mcp-application.js";
import { invoiceQuestionSchema } from "./mcp-contracts.js";
import { handleJeffRequest } from "./jeff/http.js";
import { JeffOAuthAuthenticator } from "./jeff/auth.js";
import type { JeffInvoiceApplication } from "./jeff/application.js";

const MCP_PATH = "/mcp";
const MAX_REQUEST_BODY_BYTES = 512 * 1024;
type EmployeeRegistry = Pick<EmployeeMcpAccessRegistry, "findEntityId">;

async function authenticateInvoiceEmployee(
  authorizationHeader: string | undefined,
  registry: EmployeeRegistry,
): Promise<string | undefined> {
  if (!authorizationHeader?.startsWith("Bearer ")) return undefined;
  const token = authorizationHeader.slice("Bearer ".length).trim();
  if (!token) return undefined;
  const tokenDigest = createHash("sha256").update(token).digest("hex");
  return await registry.findEntityId(tokenDigest) ?? undefined;
}

async function readJsonRequestBody(
  request: IncomingMessage,
): Promise<object | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = chunk as Buffer;
    size += buffer.byteLength;
    if (size > MAX_REQUEST_BODY_BYTES) {
      throw new Error("MCP request body exceeds the configured limit.");
    }
    chunks.push(buffer);
  }
  if (chunks.length === 0) return undefined;
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new Error("MCP request body must be a JSON object.");
  }
  return body;
}

function createInvoiceMcpServer(
  application: InvoiceMcpApplication,
  actorId: string,
): McpServer {
  const server = new McpServer({
    name: "cirqle-invoice-agent",
    version: "1.0.0",
  });
  server.registerTool(
    "ask_invoice",
    {
      description: [
        "Ask CIRQLE Invoice Agent in plain language to analyze an invoice and",
        "create an unfunded payment draft in Revolut, Mercury, or Wise. One",
        "call is one turn: include relevant prior user and assistant turns in",
        "`conversation`, and use a new `requestId` for each turn. Repeating a",
        "`requestId` replays that durable turn. Include `attachment` with the",
        "first turn for a PDF or image; follow-up answers remain free-form.",
      ].join(" "),
      inputSchema: invoiceQuestionSchema,
    },
    async input => {
      const result = await application.handleMcpConversation(
        actorId,
        invoiceQuestionSchema.parse(input),
      );
      if (result.status !== "answered") {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({ error: result.status }),
            },
          ],
        };
      }
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              status: "answered",
              message: result.message,
              outcome: result.outcome,
            }),
          },
        ],
      };
    },
  );
  return server;
}

async function handleMcpRequest(options: {
  request: IncomingMessage;
  response: ServerResponse;
  application: InvoiceMcpApplication;
  employeeRegistry: EmployeeRegistry;
}): Promise<void> {
  if (options.request.method !== "POST") {
    options.response
      .writeHead(405, { allow: "POST", "content-type": "application/json" })
      .end(JSON.stringify({ error: "method_not_allowed" }));
    return;
  }
  const actorId = await authenticateInvoiceEmployee(
    options.request.headers.authorization,
    options.employeeRegistry,
  );
  if (!actorId) {
    options.response
      .writeHead(401, {
        "content-type": "application/json",
        "www-authenticate": "Bearer",
      })
      .end(JSON.stringify({ error: "unauthorized" }));
    return;
  }

  const server = createInvoiceMcpServer(options.application, actorId);
  const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
  try {
    await server.connect(transport as Transport);
    await transport.handleRequest(
      options.request,
      options.response,
      await readJsonRequestBody(options.request),
    );
  } finally {
    await transport.close();
    await server.close();
  }
}

export function createInvoiceInboundMcpHttpServer(
  configuration: InvoiceIngressConfiguration,
  application: InvoiceMcpApplication,
  registry?: EmployeeRegistry,
  jeffApplication?: JeffInvoiceApplication,
) {
  const jeffAuthenticator = configuration.jeff ? new JeffOAuthAuthenticator(configuration.jeff) : undefined;
  const employeeRegistry =
    registry ??
    new EmployeeMcpAccessRegistry({
      databaseUrl: configuration.accessRegistryDatabaseUrl,
      grant: { service: "invoice", scope: "invoice" },
      onUnavailable: service => {
        console.error("employee_mcp_registry_lookup_failed", { service });
      },
    });

  return createServer((request, response) => {
    void (async () => {
      try {
        if (await handleJeffRequest({ request, response,
          ...(jeffApplication ? { application: jeffApplication } : {}),
          ...(jeffAuthenticator ? { authenticator: jeffAuthenticator } : {}),
        })) return;
        if (request.url?.split("?")[0] !== MCP_PATH) {
          response
            .writeHead(404, { "content-type": "application/json" })
            .end(JSON.stringify({ error: "not_found" }));
          return;
        }
        await handleMcpRequest({
          request,
          response,
          application,
          employeeRegistry,
        });
      } catch (error) {
        console.error("invoice_agent_mcp_request_failed", {
          errorName: error instanceof Error ? error.name : "UnknownError",
        });
        if (!response.headersSent) {
          response
            .writeHead(500, { "content-type": "application/json" })
            .end(JSON.stringify({ error: "internal_error" }));
        }
      }
    })();
  });
}

import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Client } from "pg";

import type { InvoiceMcpIngressConfiguration } from "../config.js";
import type { InvoiceMcpApplication } from "./invoice-mcp-application.js";
import { createInvoiceMcpServer } from "./invoice-mcp-tools.js";

const MAX_REQUEST_BODY_BYTES = 2 * 1024 * 1024;

async function authenticateMcpActor(
  request: IncomingMessage,
  configuration: InvoiceMcpIngressConfiguration,
): Promise<string | undefined> {
  const header = request.headers.authorization;
  if (!header?.startsWith("Bearer ")) {
    return undefined;
  }
  const token = header.slice("Bearer ".length).trim();
  if (!token) {
    return undefined;
  }
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const configuredActor = configuration.actorIdByTokenHash.get(tokenHash);
  if (configuredActor) return configuredActor;
  if (!configuration.accessRegistryDatabaseUrl) return undefined;

  const client = new Client({
    connectionString: configuration.accessRegistryDatabaseUrl,
  });
  try {
    await client.connect();
    const result = await client.query<{ entity_id: string }>(
      `SELECT access.entity_id
         FROM entity_mcp_access access
         JOIN entity_mcp_credentials credential
           ON credential.entity_id = access.entity_id
         JOIN entities entity ON entity.entity_id = access.entity_id
        WHERE access.service = 'invoice'
          AND credential.token_digest = $1
          AND 'invoice' = ANY(access.scopes)
          AND entity.status = 'active'
          AND entity.entity_type = 'person'
          AND entity.attributes_json ->> 'role' = 'employee'`,
      [tokenHash],
    );
    return result.rows[0]?.entity_id;
  } catch {
    return undefined;
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function readJsonRequestBody(
  request: IncomingMessage,
): Promise<unknown> {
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
  return chunks.length === 0
    ? undefined
    : JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export async function handleInvoiceMcpRequest(options: {
  request: IncomingMessage;
  response: ServerResponse;
  application: InvoiceMcpApplication;
  configuration: InvoiceMcpIngressConfiguration;
}): Promise<void> {
  const actorId = await authenticateMcpActor(options.request, options.configuration);
  if (!actorId) {
    options.response
      .writeHead(401, {
        "content-type": "application/json",
        "www-authenticate": "Bearer",
      })
      .end(JSON.stringify({ error: "unauthorized" }));
    return;
  }

  const server = createInvoiceMcpServer({
    application: options.application,
    configuration: options.configuration,
    actorId,
  });
  // Omitting sessionIdGenerator is what puts the transport in stateless mode.
  // Every request carries its own bearer token, so there is no session to keep.
  const transport = new StreamableHTTPServerTransport({
    enableJsonResponse: true,
  });
  options.response.on("close", () => {
    void transport.close();
    void server.close();
  });

  // The SDK types the transport's optional callbacks as `T | undefined`, which
  // this repository's exactOptionalPropertyTypes rejects. Identical at runtime.
  await server.connect(transport as unknown as Parameters<McpServer["connect"]>[0]);
  await transport.handleRequest(
    options.request,
    options.response,
    await readJsonRequestBody(options.request),
  );
}

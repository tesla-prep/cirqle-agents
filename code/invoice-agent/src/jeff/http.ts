import type { IncomingMessage, ServerResponse } from "node:http";
import { ZodError } from "zod";

import { InvoiceHttpError } from "../invoice/http-client.js";
import type { JeffInvoiceApplication } from "./application.js";
import { JeffAuthenticationError, type JeffOAuthAuthenticator } from "./auth.js";
import { jeffCommandSchema, jeffOpaqueIdSchema } from "./contracts.js";
import { JeffConflictError } from "./state.js";

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "cache-control": "no-store", "content-type": "application/json" }).end(JSON.stringify(body));
}

export async function handleJeffRequest(options: {
  request: IncomingMessage;
  response: ServerResponse;
  application?: JeffInvoiceApplication;
  authenticator?: JeffOAuthAuthenticator;
}): Promise<boolean> {
  const { request, response, application, authenticator } = options;
  const path = request.url?.split("?", 1)[0] ?? "";
  if (!path.startsWith("/v1/jeff/")) return false;
  if (!application || !authenticator) {
    json(response, 503, { error: "disabled" });
    return true;
  }
  try {
    if (request.method === "GET" && path === "/v1/jeff/preflight") {
      await authenticator.authenticate(request, "jeff");
      await application.preflight();
      json(response, 200, { schemaVersion: "1", enabled: true });
      return true;
    }
    const match = /^\/v1\/jeff\/submissions\/([^/]+):(submit|answer|choose-provider|cancel|provider-status|status)$/.exec(path);
    if (!match) { json(response, 404, { error: "not_found" }); return true; }
    const submissionId = jeffOpaqueIdSchema.parse(decodeURIComponent(match[1]!));
    const action = match[2]!;
    const callerId = await authenticator.authenticate(request, action === "provider-status" ? "status_reporter" : "jeff");
    if (request.method === "GET" && action === "status") {
      json(response, 200, await application.status(submissionId, callerId));
    } else if (request.method === "POST" && action !== "status") {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of request) {
        const bytes = Buffer.from(chunk);
        size += bytes.length;
        if (size > 256 * 1024) { json(response, 413, { error: "too_large" }); return true; }
        chunks.push(bytes);
      }
      const command = jeffCommandSchema.parse({ action, input: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
      json(response, 200, await application.command(submissionId, callerId, command));
    } else json(response, 405, { error: "method_not_allowed" });
  } catch (error) {
    const status = error instanceof JeffAuthenticationError ? 401
      : error instanceof ZodError || error instanceof SyntaxError || error instanceof URIError ? 400
      : error instanceof JeffConflictError ? 409
      : error instanceof InvoiceHttpError && error.code === "conflict" ? 409
      : error instanceof InvoiceHttpError && error.code === "not_found" ? 404 : 503;
    json(response, status, { error: status === 401 ? "unauthorized" : status === 400 ? "invalid_input" : status === 409 ? "conflict" : status === 404 ? "not_found" : "unavailable" });
  }
  return true;
}

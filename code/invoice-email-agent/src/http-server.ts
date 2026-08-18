import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import type { InvoiceEmailConfiguration } from "./config.js";
import type { ReadinessState } from "./readiness.js";

export type InvoiceEmailRouteHandler = (
  request: IncomingMessage,
  response: ServerResponse,
) => Promise<boolean>;

function json(response: ServerResponse, status: number, body: unknown): void {
  response
    .writeHead(status, {
      "cache-control": "no-store",
      "content-type": "application/json",
    })
    .end(JSON.stringify(body));
}

export function createInvoiceEmailHttpServer(options: {
  configuration: InvoiceEmailConfiguration;
  readiness: ReadinessState;
  route?: InvoiceEmailRouteHandler;
}): Server {
  return createServer((request, response) => {
    void (async () => {
      const path = request.url?.split("?", 1)[0];
      if (request.method === "GET" && path === "/healthz") {
        json(response, 200, { status: "alive" });
        return;
      }
      if (request.method === "GET" && path === "/readyz") {
        const readiness = options.readiness.snapshot();
        json(response, readiness.ready ? 200 : 503, readiness);
        return;
      }
      if (options.route && await options.route(request, response)) return;
      json(response, 404, { error: "not_found" });
    })().catch(() => {
      if (!response.headersSent) json(response, 500, { error: "internal_error" });
      else response.destroy();
    });
  });
}

export async function listenInvoiceEmailHttpServer(
  server: Server,
  configuration: InvoiceEmailConfiguration,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(configuration.http.port, configuration.http.host, resolve);
  });
}

export async function closeInvoiceEmailHttpServer(server: Server): Promise<void> {
  await new Promise<void>(resolve => server.close(() => resolve()));
}

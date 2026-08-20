import {
  createServer,
  type Server,
  type ServerResponse,
} from "node:http";

import type { CustomerFacingConfiguration } from "./config.js";
import type { CustomerConversationTemporalClient } from "./temporal/client.js";
import {
  readRespondIoWebhook,
  RespondIoWebhookValidationError,
} from "./respond-io-webhook.js";
import type { CustomerFacingLogger } from "./logger.js";

type JsonPrimitive = string | number | boolean | null;
type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

function json(response: ServerResponse, status: number, body: JsonValue): void {
  response
    .writeHead(status, {
      "cache-control": "no-store",
      "content-type": "application/json",
    })
    .end(JSON.stringify(body));
}

export function createCustomerFacingHttpServer(options: {
  configuration: CustomerFacingConfiguration;
  temporal: CustomerConversationTemporalClient;
  logger: CustomerFacingLogger;
}): Server {
  const server = createServer(
    {
      headersTimeout: 5_000,
      requestTimeout: 5_000,
      maxHeaderSize: 16 * 1024,
    },
    (request, response) => {
      void (async () => {
        const path = request.url?.split("?", 1)[0];
        if (request.method === "GET" && path === "/healthz") {
          json(response, 200, { status: "alive" });
          return;
        }
        // The listener opens only after the worker and Temporal client are up,
        // so serving at all is the readiness signal. A failing admission is
        // reported per request, not by dropping the whole replica out of
        // rotation while the shared dependency recovers.
        if (request.method === "GET" && path === "/readyz") {
          json(response, 200, { ready: true });
          return;
        }
        if (
          request.method !== "POST" ||
          path !== options.configuration.respondIo.webhookPath
        ) {
          json(response, 404, { error: "not_found" });
          return;
        }
        let normalized;
        try {
          normalized = await readRespondIoWebhook(request, {
            signingKeys: options.configuration.respondIo.signingKeys,
            maxWebhookBytes: options.configuration.limits.maxWebhookBytes,
            assignees: options.configuration.respondIo.assignees,
            smsChannelIds: options.configuration.respondIo.smsChannelIds,
            enabledChannels: options.configuration.respondIo.enabledChannels,
            allowedChannelIds:
              options.configuration.respondIo.allowedChannelIds,
            maxMessageCharacters:
              options.configuration.limits.maxMessageCharacters,
            policy: {
              chatGenerationIdleMs:
                options.configuration.limits.chatGenerationIdleMs,
              humanTakeoverIdleMs:
                options.configuration.limits.humanTakeoverIdleMs,
              receptionEnabled:
                options.configuration.respondIo.receptionEnabled,
              salesEnabled: options.configuration.respondIo.salesEnabled,
              supportEnabled: options.configuration.respondIo.supportEnabled,
            },
          });
        } catch (error) {
          if (error instanceof RespondIoWebhookValidationError) {
            options.logger.write({
              event: "webhook_rejected",
              errorClass:
                error.code === "authentication"
                  ? "authentication"
                  : "contract",
              ...(error.invalidFields.length > 0
                ? { invalidFields: error.invalidFields.join(",") }
                : {}),
            });
            json(
              response,
              error.code === "too_large"
                ? 413
                : error.code === "authentication"
                  ? 401
                  : 400,
              { error: "invalid_webhook" },
            );
            return;
          }
          throw error;
        }
        if (normalized.status === "ignored") {
          options.logger.write({ event: "webhook_ignored" });
          json(response, 200, { accepted: false, ignored: normalized.reason });
          return;
        }
        try {
          await options.temporal.admit(normalized.event);
          options.logger.write({
            event: "webhook_accepted",
            eventId: normalized.event.eventId,
            contactId: normalized.event.contactId,
          });
          json(response, 200, {
            accepted: true,
            event_id: normalized.event.eventId,
          });
        } catch {
          options.logger.write({
            event: "webhook_unavailable",
            eventId: normalized.event.eventId,
            contactId: normalized.event.contactId,
            errorClass: "unavailable",
          });
          json(response, 503, { error: "admission_unavailable" });
        }
      })().catch(() => {
        options.logger.write({
          event: "webhook_unavailable",
          errorClass: "unexpected",
        });
        if (!response.headersSent) {
          json(response, 500, { error: "internal_error" });
        } else {
          response.destroy();
        }
      });
    },
  );
  server.maxHeadersCount = 100;
  return server;
}

export async function listenCustomerFacingHttpServer(
  server: Server,
  configuration: CustomerFacingConfiguration,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(configuration.port, configuration.host, resolve);
  });
}

export async function closeCustomerFacingHttpServer(server: Server): Promise<void> {
  await new Promise<void>(resolve => server.close(() => resolve()));
}

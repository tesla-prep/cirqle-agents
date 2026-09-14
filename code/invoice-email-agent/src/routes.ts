import type { ServerResponse } from "node:http";

import type { InvoiceEmailRouteHandler } from "./http-server.js";
import type { InvoiceEmailRuntime } from "./runtime.js";
import { TelegramWebhookValidationError } from "./telegram-webhook.js";

function json(response: ServerResponse, status: number, body: unknown): void {
  response
    .writeHead(status, {
      "cache-control": "no-store",
      "content-type": "application/json",
    })
    .end(JSON.stringify(body));
}

export function createInvoiceEmailRoutes(runtime: InvoiceEmailRuntime): InvoiceEmailRouteHandler {
  const callbackPath = new URL(runtime.configuration.callback.publicUrl).pathname;
  return async (request, response) => {
    const path = request.url?.split("?", 1)[0] ?? "";
    if (request.method === "POST" && path === "/v1/gmail/notifications") {
      if (!runtime.configuration.features.ingress || !runtime.temporalCommands
        || runtime.configuration.gmail.intake.mode !== "push") {
        json(response, 503, { error: "disabled" });
        return true;
      }
      let notification;
      try {
        notification = await runtime.gmailPush.verify(request);
      } catch {
        json(response, 401, { error: "invalid_notification" });
        return true;
      }
      try {
        await runtime.temporalCommands.startGmailNotification(notification);
        json(response, 202, { accepted: true });
      } catch {
        json(response, 503, { error: "notification_unavailable" });
      }
      return true;
    }

    if (request.method === "POST" && path === callbackPath) {
      if (!runtime.configuration.features.callbacks || !runtime.temporalCommands) {
        json(response, 503, { error: "disabled" });
        return true;
      }
      let callback;
      try {
        callback = await runtime.statusCallbacks.verify(request);
      } catch {
        json(response, 401, { error: "invalid_callback" });
        return true;
      }
      try {
        const signaled = await runtime.temporalCommands.signalStatus(callback);
        // GBrain persisted the ordered event before delivery. A workflow may
        // already have reconciled the same terminal state and closed, so a
        // missing execution is still a durable callback acknowledgment.
        json(response, 202, { accepted: true, signaled });
      } catch {
        json(response, 503, { error: "callback_unavailable" });
      }
      return true;
    }

    if (request.method === "POST" && path === "/v1/telegram/webhook") {
      if (!runtime.configuration.features.ingress || !runtime.telegramWebhook) {
        json(response, 503, { error: "disabled" });
        return true;
      }
      try {
        const result = await runtime.telegramWebhook.handle(request);
        if (result.status === "reply" && runtime.configuration.features.outbound) {
          json(response, 200, {
            method: "sendMessage",
            chat_id: result.chatId,
            text: result.text,
          });
        } else {
          json(response, 200, { ok: true });
        }
      } catch (error) {
        if (error instanceof TelegramWebhookValidationError) {
          json(response, 401, { error: "invalid_update" });
        } else {
          json(response, 503, { error: "telegram_unavailable" });
        }
      }
      return true;
    }
    return false;
  };
}

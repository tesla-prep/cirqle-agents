import type { IncomingMessage, ServerResponse } from "node:http";

import { ZodError, type ZodType } from "zod";

import type { InvoiceMcpIngressConfiguration } from "../config.js";
import { InvoiceHttpError } from "../invoice/http-client.js";
import { InvoiceMcpError } from "../mcp/invoice-mcp-application.js";
import { JeffInvoiceApplication } from "./application.js";
import { JeffAuthenticationError, JeffOAuthAuthenticator } from "./auth.js";
import {
  jeffAnswerSchema,
  jeffCancelSchema,
  jeffProviderSchema,
  jeffProviderStatusSchema,
  jeffSubmitSchema,
} from "./contracts.js";

const MAX_BODY_BYTES = 256 * 1024;
const SUBMISSION_PATH = /^\/v1\/jeff\/submissions\/([^/:]+)(?::([a-z-]+))?$/;

function json(response: ServerResponse, status: number, body: unknown): void {
  response
    .writeHead(status, {
      "cache-control": "no-store",
      "content-type": "application/json",
    })
    .end(JSON.stringify(body));
}

async function parseBody<T>(request: IncomingMessage, schema: ZodType<T>): Promise<T> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = chunk as Buffer;
    size += bytes.length;
    if (size > MAX_BODY_BYTES) throw new ZodError([]);
    chunks.push(bytes);
  }
  return schema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
}

function failureStatus(error: unknown): number {
  if (error instanceof JeffAuthenticationError) return 401;
  if (error instanceof ZodError) return 400;
  if (error instanceof InvoiceMcpError) {
    if (error.code === "not_found") return 404;
    if (error.code === "invalid_input") return 400;
    if (error.code === "busy" || error.code === "invalid_state") return 409;
    return 503;
  }
  if (error instanceof InvoiceHttpError) {
    if (error.code === "not_found") return 404;
    if (error.code === "invalid_input" || error.code === "contract") return 400;
    if (error.code === "conflict") return 409;
    if (error.code === "auth") return 502;
    return 503;
  }
  return 409;
}

export async function handleJeffRequest(options: {
  request: IncomingMessage;
  response: ServerResponse;
  application: JeffInvoiceApplication;
  authenticator: JeffOAuthAuthenticator;
  configuration: InvoiceMcpIngressConfiguration;
}): Promise<boolean> {
  const path = options.request.url?.split("?", 1)[0] ?? "";
  if (!path.startsWith("/v1/jeff/")) return false;
  try {
    if (options.request.method === "GET" && path === "/v1/jeff/preflight") {
      await options.authenticator.authenticate(options.request, "jeff");
      json(options.response, 200, {
        schemaVersion: "1",
        enabled: options.configuration.jeff.enabled,
      });
      return true;
    }
    if (!options.configuration.jeff.enabled) {
      json(options.response, 503, { error: "disabled" });
      return true;
    }
    const match = SUBMISSION_PATH.exec(path);
    const encodedSubmissionId = match?.[1];
    if (!encodedSubmissionId) {
      json(options.response, 404, { error: "not_found" });
      return true;
    }
    const submissionId = decodeURIComponent(encodedSubmissionId);
    const action = match?.[2];
    if (action === "provider-status") {
      await options.authenticator.authenticate(options.request, "status_reporter");
    } else {
      await options.authenticator.authenticate(options.request, "jeff");
    }

    let result: unknown;
    if (options.request.method === "POST" && action === "submit") {
      result = await options.application.submit(
        submissionId,
        await parseBody(options.request, jeffSubmitSchema),
      );
    } else if (options.request.method === "POST" && action === "answer") {
      result = await options.application.answer(
        submissionId,
        await parseBody(options.request, jeffAnswerSchema),
      );
    } else if (options.request.method === "POST" && action === "choose-provider") {
      result = await options.application.chooseProvider(
        submissionId,
        await parseBody(options.request, jeffProviderSchema),
      );
    } else if (options.request.method === "POST" && action === "cancel") {
      result = await options.application.cancel(
        submissionId,
        await parseBody(options.request, jeffCancelSchema),
      );
    } else if (options.request.method === "POST" && action === "provider-status") {
      result = await options.application.recordProviderStatus(
        submissionId,
        await parseBody(options.request, jeffProviderStatusSchema),
      );
    } else if (options.request.method === "GET" && action === "status") {
      result = await options.application.status(submissionId);
    } else {
      json(options.response, 404, { error: "not_found" });
      return true;
    }
    json(options.response, 200, result);
  } catch (error) {
    const status = failureStatus(error);
    json(options.response, status, {
      error: status === 401
        ? "unauthorized"
        : status === 404
          ? "not_found"
          : status === 409
            ? "conflict"
            : status === 400
              ? "invalid_input"
              : "unavailable",
    });
  }
  return true;
}

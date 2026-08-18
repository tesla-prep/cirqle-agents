import type { ClientCredentialsProvider } from "@modelcontextprotocol/sdk/client/auth-extensions.js";
import { auth } from "@modelcontextprotocol/sdk/client/auth.js";
import { z } from "zod";

import type { InvoiceApiConfiguration } from "../config.js";
import { createClientCredentialsProvider } from "../oauth-client-credentials.js";

const MAX_RESPONSE_BYTES = 512 * 1024;

export type InvoiceHttpErrorCode =
  | "auth"
  | "conflict"
  | "contract"
  | "invalid_input"
  | "not_found"
  | "timeout"
  | "unavailable";

export class InvoiceHttpError extends Error {
  readonly code: InvoiceHttpErrorCode;

  constructor(code: InvoiceHttpErrorCode) {
    super(`GBrain invoice request failed: ${code}.`);
    this.name = "InvoiceHttpError";
    this.code = code;
  }
}

async function boundedJson(response: Response): Promise<unknown> {
  if (!response.body) {
    throw new InvoiceHttpError("contract");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let byteLength = 0;
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) {
      break;
    }
    byteLength += chunk.value.byteLength;
    if (byteLength > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw new InvoiceHttpError("contract");
    }
    chunks.push(chunk.value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new InvoiceHttpError("contract");
  }
}

function classifyNetworkFailure(error: unknown): never {
  if (error instanceof InvoiceHttpError) {
    throw error;
  }
  if (
    error instanceof DOMException &&
    (error.name === "AbortError" || error.name === "TimeoutError")
  ) {
    throw new InvoiceHttpError("timeout");
  }
  throw new InvoiceHttpError("unavailable");
}

export class InvoiceHttpClient {
  private readonly configuration: InvoiceApiConfiguration;
  private readonly authProvider: ClientCredentialsProvider;

  constructor(configuration: InvoiceApiConfiguration) {
    this.configuration = configuration;
    this.authProvider = createClientCredentialsProvider({
      clientId: configuration.clientId,
      clientSecret: configuration.clientSecret,
      clientName: `cirqle-invoice-${configuration.scope}`,
      scope: configuration.scope,
    });
  }

  protected async jsonRequest<T>(
    path: string,
    method: "POST" | "PUT",
    body: unknown,
    schema: z.ZodType<T>,
  ): Promise<T> {
    return await this.request(
      path,
      {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
      schema,
    );
  }

  protected async request<T>(
    path: string,
    init: RequestInit,
    schema: z.ZodType<T>,
  ): Promise<T> {
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const token = await this.accessToken(attempt === 1);
        const response = await fetch(new URL(path, this.baseUrl()), {
          ...init,
          headers: {
            ...Object.fromEntries(new Headers(init.headers).entries()),
            Authorization: `Bearer ${token}`,
          },
          signal: AbortSignal.timeout(this.configuration.timeoutMs),
        });
        if (response.status === 401 && attempt === 0) {
          await response.body?.cancel().catch(() => undefined);
          continue;
        }
        if (response.status === 401 || response.status === 403) {
          await response.body?.cancel().catch(() => undefined);
          throw new InvoiceHttpError("auth");
        }
        if (response.status === 409) {
          await response.body?.cancel().catch(() => undefined);
          throw new InvoiceHttpError("conflict");
        }
        if (response.status === 404) {
          await response.body?.cancel().catch(() => undefined);
          throw new InvoiceHttpError("not_found");
        }
        if (
          response.status === 400 ||
          response.status === 413 ||
          response.status === 422
        ) {
          await response.body?.cancel().catch(() => undefined);
          throw new InvoiceHttpError("invalid_input");
        }
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          throw new InvoiceHttpError("unavailable");
        }
        try {
          return schema.parse(await boundedJson(response));
        } catch (error) {
          if (error instanceof InvoiceHttpError) {
            throw error;
          }
          throw new InvoiceHttpError("contract");
        }
      }
      throw new InvoiceHttpError("auth");
    } catch (error) {
      classifyNetworkFailure(error);
    }
  }

  protected async rawRequest(
    path: string,
    init: RequestInit,
  ): Promise<Response> {
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const token = await this.accessToken(attempt === 1);
        const response = await fetch(new URL(path, this.baseUrl()), {
          ...init,
          headers: {
            ...Object.fromEntries(new Headers(init.headers).entries()),
            Authorization: `Bearer ${token}`,
          },
          signal: AbortSignal.timeout(this.configuration.timeoutMs),
        });
        if (response.status === 401 && attempt === 0) {
          await response.body?.cancel().catch(() => undefined);
          continue;
        }
        if (response.status === 401 || response.status === 403) {
          await response.body?.cancel().catch(() => undefined);
          throw new InvoiceHttpError("auth");
        }
        if (response.status === 409) {
          await response.body?.cancel().catch(() => undefined);
          throw new InvoiceHttpError("conflict");
        }
        if (response.status === 404) {
          await response.body?.cancel().catch(() => undefined);
          throw new InvoiceHttpError("not_found");
        }
        if ([400, 413, 422].includes(response.status)) {
          await response.body?.cancel().catch(() => undefined);
          throw new InvoiceHttpError("invalid_input");
        }
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          throw new InvoiceHttpError("unavailable");
        }
        return response;
      }
      throw new InvoiceHttpError("auth");
    } catch (error) {
      classifyNetworkFailure(error);
    }
  }

  private baseUrl(): URL {
    return new URL(
      this.configuration.baseUrl.endsWith("/")
        ? this.configuration.baseUrl
        : `${this.configuration.baseUrl}/`,
    );
  }

  private async accessToken(refresh: boolean): Promise<string> {
    if (refresh || !this.authProvider.tokens()?.access_token) {
      try {
        await auth(this.authProvider, {
          serverUrl: this.configuration.baseUrl,
          scope: this.configuration.scope,
          fetchFn: async (input, init) => {
            const timeoutSignal = AbortSignal.timeout(
              this.configuration.timeoutMs,
            );
            const signal = init?.signal
              ? AbortSignal.any([init.signal, timeoutSignal])
              : timeoutSignal;
            return await fetch(input, { ...init, signal });
          },
        });
      } catch (error) {
        classifyNetworkFailure(error);
      }
    }
    const token = this.authProvider.tokens()?.access_token;
    if (!token) {
      throw new InvoiceHttpError("auth");
    }
    return token;
  }
}

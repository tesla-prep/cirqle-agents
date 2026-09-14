import type { ClientCredentialsProvider } from "@modelcontextprotocol/sdk/client/auth-extensions.js";
import { ClientCredentialsProvider as McpClientCredentialsProvider } from "@modelcontextprotocol/sdk/client/auth-extensions.js";
import { auth } from "@modelcontextprotocol/sdk/client/auth.js";
import { z } from "zod";

import type { OAuthServiceConfiguration } from "./config.js";

const MAX_JSON_RESPONSE_BYTES = 512 * 1024;

export type ServiceHttpErrorCode =
  | "auth"
  | "conflict"
  | "contract"
  | "invalid_input"
  | "not_found"
  | "timeout"
  | "unavailable";

export class ServiceHttpError extends Error {
  constructor(readonly code: ServiceHttpErrorCode) {
    super(`Invoice service request failed: ${code}.`);
    this.name = "ServiceHttpError";
  }
}

function createAuthProvider(configuration: OAuthServiceConfiguration): ClientCredentialsProvider {
  const options = {
    clientId: configuration.clientId,
    clientSecret: configuration.clientSecret,
    clientName: "cirqle-invoice-email-agent",
    scope: configuration.scope,
  };
  return Object.assign(new McpClientCredentialsProvider(options), {
    addClientAuthentication(
      _headers: Headers,
      parameters: URLSearchParams,
    ): void {
      parameters.set("client_id", options.clientId);
      parameters.set("client_secret", options.clientSecret);
    },
  });
}

async function boundedJson(response: Response): Promise<unknown> {
  if (!response.body) throw new ServiceHttpError("contract");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    size += chunk.value.byteLength;
    if (size > MAX_JSON_RESPONSE_BYTES) {
      await reader.cancel();
      throw new ServiceHttpError("contract");
    }
    chunks.push(chunk.value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ServiceHttpError("contract");
  }
}

function classifyFailure(error: unknown): never {
  if (error instanceof ServiceHttpError) throw error;
  if (error instanceof DOMException && ["AbortError", "TimeoutError"].includes(error.name)) {
    throw new ServiceHttpError("timeout");
  }
  throw new ServiceHttpError("unavailable");
}

export class OAuthHttpClient {
  private readonly authProvider: ClientCredentialsProvider;

  constructor(private readonly configuration: OAuthServiceConfiguration) {
    this.authProvider = createAuthProvider(configuration);
  }

  async jsonRequest<T>(
    path: string,
    init: RequestInit,
    schema: z.ZodType<T>,
  ): Promise<T> {
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const token = await this.accessToken(attempt === 1);
        const response = await fetch(this.requestUrl(path), {
          ...init,
          headers: {
            ...Object.fromEntries(new Headers(init.headers).entries()),
            authorization: `Bearer ${token}`,
          },
          signal: AbortSignal.timeout(this.configuration.timeoutMs),
        });
        if (response.status === 401 && attempt === 0) {
          await response.body?.cancel().catch(() => undefined);
          continue;
        }
        if ([401, 403].includes(response.status)) {
          await response.body?.cancel().catch(() => undefined);
          throw new ServiceHttpError("auth");
        }
        if (response.status === 404) {
          await response.body?.cancel().catch(() => undefined);
          throw new ServiceHttpError("not_found");
        }
        if (response.status === 409) {
          await response.body?.cancel().catch(() => undefined);
          throw new ServiceHttpError("conflict");
        }
        if ([400, 413, 422].includes(response.status)) {
          await response.body?.cancel().catch(() => undefined);
          throw new ServiceHttpError("invalid_input");
        }
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          throw new ServiceHttpError("unavailable");
        }
        return schema.parse(await boundedJson(response));
      }
      throw new ServiceHttpError("auth");
    } catch (error) {
      classifyFailure(error);
    }
  }

  async rawRequest(path: string, init: RequestInit): Promise<Response> {
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const token = await this.accessToken(attempt === 1);
        const response = await fetch(this.requestUrl(path), {
          ...init,
          headers: {
            ...Object.fromEntries(new Headers(init.headers).entries()),
            authorization: `Bearer ${token}`,
          },
          signal: AbortSignal.timeout(this.configuration.timeoutMs),
        });
        if (response.status === 401 && attempt === 0) {
          await response.body?.cancel().catch(() => undefined);
          continue;
        }
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          if ([401, 403].includes(response.status)) throw new ServiceHttpError("auth");
          if (response.status === 404) throw new ServiceHttpError("not_found");
          if (response.status === 409) throw new ServiceHttpError("conflict");
          if ([400, 413, 422].includes(response.status)) throw new ServiceHttpError("invalid_input");
          throw new ServiceHttpError("unavailable");
        }
        return response;
      }
      throw new ServiceHttpError("auth");
    } catch (error) {
      classifyFailure(error);
    }
  }

  // A service may be mounted under a path prefix, so resolve request paths
  // relative to the base. `new URL("/v1/x", ".../invoice/")` would drop the
  // prefix and send the call to the host root.
  private requestUrl(path: string): URL {
    return new URL(path.replace(/^\/+/, ""), this.baseUrl());
  }

  private baseUrl(): URL {
    return new URL(this.configuration.baseUrl.endsWith("/")
      ? this.configuration.baseUrl
      : `${this.configuration.baseUrl}/`);
  }

  private async accessToken(refresh: boolean): Promise<string> {
    if (refresh || !this.authProvider.tokens()?.access_token) {
      try {
        await auth(this.authProvider, {
          serverUrl: this.configuration.authorizationServerUrl,
          scope: this.configuration.scope,
          fetchFn: async (input, init) => await fetch(input, {
            ...init,
            signal: AbortSignal.timeout(this.configuration.timeoutMs),
          }),
        });
      } catch (error) {
        classifyFailure(error);
      }
    }
    const token = this.authProvider.tokens()?.access_token;
    if (!token) throw new ServiceHttpError("auth");
    return token;
  }
}

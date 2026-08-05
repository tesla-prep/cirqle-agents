import { ClientCredentialsProvider } from "@modelcontextprotocol/sdk/client/auth-extensions.js";
import { auth } from "@modelcontextprotocol/sdk/client/auth.js";
import { z } from "zod";

import type { SnapshotClientConfiguration } from "../config.js";

const MAX_RESPONSE_BYTES = 512 * 1024;

export type SnapshotClientErrorCode =
  | "auth"
  | "conflict"
  | "contract"
  | "invalid_input"
  | "timeout"
  | "unavailable";

export class SnapshotClientError extends Error {
  readonly code: SnapshotClientErrorCode;

  constructor(code: SnapshotClientErrorCode) {
    super(`GBrain snapshot request failed: ${code}.`);
    this.name = "SnapshotClientError";
    this.code = code;
  }
}

async function boundedJson(response: Response): Promise<unknown> {
  if (!response.body) {
    throw new SnapshotClientError("contract");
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
      throw new SnapshotClientError("contract");
    }
    chunks.push(chunk.value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new SnapshotClientError("contract");
  }
}

function classifyNetworkFailure(error: unknown): never {
  if (error instanceof SnapshotClientError) {
    throw error;
  }
  if (
    error instanceof DOMException &&
    (error.name === "AbortError" || error.name === "TimeoutError")
  ) {
    throw new SnapshotClientError("timeout");
  }
  throw new SnapshotClientError("unavailable");
}

export class SnapshotHttpClient {
  private readonly configuration: SnapshotClientConfiguration;
  private readonly authProvider: ClientCredentialsProvider;

  constructor(configuration: SnapshotClientConfiguration) {
    this.configuration = configuration;
    this.authProvider = Object.assign(
      new ClientCredentialsProvider({
        clientId: configuration.clientId,
        clientSecret: configuration.clientSecret,
        clientName: `cirqle-invoice-${configuration.scope}`,
        scope: configuration.scope,
      }),
      {
        addClientAuthentication(
          _headers: Headers,
          parameters: URLSearchParams,
        ): void {
          parameters.set("client_id", configuration.clientId);
          parameters.set("client_secret", configuration.clientSecret);
        },
      },
    );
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
          throw new SnapshotClientError("auth");
        }
        if (response.status === 409) {
          await response.body?.cancel().catch(() => undefined);
          throw new SnapshotClientError("conflict");
        }
        if (response.status === 400 || response.status === 422) {
          await response.body?.cancel().catch(() => undefined);
          throw new SnapshotClientError("invalid_input");
        }
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          throw new SnapshotClientError("unavailable");
        }
        try {
          return schema.parse(await boundedJson(response));
        } catch (error) {
          if (error instanceof SnapshotClientError) {
            throw error;
          }
          throw new SnapshotClientError("contract");
        }
      }
      throw new SnapshotClientError("auth");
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
      throw new SnapshotClientError("auth");
    }
    return token;
  }
}

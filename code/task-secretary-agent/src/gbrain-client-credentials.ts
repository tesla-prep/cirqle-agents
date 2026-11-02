import { z } from "zod";

import type { GBrainClientConfiguration } from "./config.js";

export type GBrainScope = "read" | "model_invocation";

const tokenResponseSchema = z.object({ access_token: z.string().min(1) });

export class GBrainClientCredentials {
  private readonly tokens = new Map<GBrainScope, Promise<string>>();

  constructor(private readonly configuration: GBrainClientConfiguration) {}

  private accessToken(scope: GBrainScope, refresh: boolean): Promise<string> {
    const cached = this.tokens.get(scope);
    if (cached && !refresh) return cached;
    const token = this.mint(scope);
    this.tokens.set(scope, token);
    token.catch(() => this.tokens.delete(scope));
    return token;
  }

  private async mint(scope: GBrainScope): Promise<string> {
    const response = await fetch(new URL("/token", this.configuration.url), {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: this.configuration.clientId,
        client_secret: this.configuration.clientSecret,
        scope,
      }),
    });
    if (!response.ok) {
      throw new Error(`GBrain token request failed with status ${response.status}.`);
    }
    return tokenResponseSchema.parse(await response.json()).access_token;
  }

  async fetch(
    scope: GBrainScope,
    input: string | URL,
    init?: RequestInit,
  ): Promise<Response> {
    const send = async (refresh: boolean): Promise<Response> => {
      const headers = new Headers(init?.headers);
      headers.set(
        "authorization",
        `Bearer ${await this.accessToken(scope, refresh)}`,
      );
      return await fetch(input, { ...init, headers });
    };
    const response = await send(false);
    if (response.status !== 401) return response;
    await response.body?.cancel().catch(() => undefined);
    return await send(true);
  }
}

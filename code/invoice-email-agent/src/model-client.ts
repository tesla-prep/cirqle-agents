import OpenAI from "openai";

import type { JeffModelConfiguration } from "./config.js";
import { OAuthHttpClient } from "./oauth-http-client.js";

function withBearer(init: RequestInit | undefined, token: string): RequestInit {
  const headers = new Headers(init?.headers);
  headers.set("authorization", `Bearer ${token}`);
  return { ...init, headers };
}

// Each request carries a token minted from Jeff's client credentials. A 401
// means the token expired or was revoked, so mint a fresh one and retry once.
export function createModelClient(configuration: JeffModelConfiguration): OpenAI {
  const tokens = new OAuthHttpClient(configuration);
  return new OpenAI({
    apiKey: "client-credentials",
    baseURL: configuration.baseUrl,
    fetch: async (url, init) => {
      const response = await fetch(url, withBearer(init, await tokens.accessToken(false)));
      if (response.status !== 401) return response;
      await response.body?.cancel().catch(() => undefined);
      return await fetch(url, withBearer(init, await tokens.accessToken(true)));
    },
  });
}

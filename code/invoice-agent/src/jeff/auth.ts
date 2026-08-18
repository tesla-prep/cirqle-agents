import type { IncomingMessage } from "node:http";

import { z } from "zod";

import type { InvoiceMcpIngressConfiguration } from "../config.js";

const identitySchema = z.object({ clientId: z.string().min(1).max(200) }).strict();

export class JeffAuthenticationError extends Error {
  constructor() {
    super("Jeff API authentication failed.");
    this.name = "JeffAuthenticationError";
  }
}

export class JeffOAuthAuthenticator {
  constructor(private readonly configuration: InvoiceMcpIngressConfiguration) {}

  async authenticate(
    request: IncomingMessage,
    role: "jeff" | "status_reporter",
  ): Promise<string> {
    const authorization = request.headers.authorization;
    if (!authorization?.startsWith("Bearer ")) throw new JeffAuthenticationError();
    const token = authorization.slice("Bearer ".length).trim();
    if (token.length < 32 || token.length > 4_096) throw new JeffAuthenticationError();
    try {
      const response = await fetch(
        new URL("v1/invoice/identity", this.baseUrl()),
        {
          method: "GET",
          headers: { authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(this.configuration.invoiceApi.timeoutMs),
        },
      );
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new JeffAuthenticationError();
      }
      const body = await response.text();
      if (Buffer.byteLength(body) > 4_096) throw new JeffAuthenticationError();
      const identity = identitySchema.parse(JSON.parse(body));
      const allowed = role === "jeff"
        ? this.configuration.jeff.clientIds
        : this.configuration.jeff.statusReporterClientIds;
      if (!allowed.has(identity.clientId)) throw new JeffAuthenticationError();
      return identity.clientId;
    } catch (error) {
      if (error instanceof JeffAuthenticationError) throw error;
      throw new JeffAuthenticationError();
    }
  }

  private baseUrl(): URL {
    const base = this.configuration.invoiceApi.baseUrl;
    return new URL(base.endsWith("/") ? base : `${base}/`);
  }
}

import type { IncomingMessage } from "node:http";
import { z } from "zod";

import type { JeffConfiguration } from "./config.js";

export class JeffAuthenticationError extends Error {}

export class JeffOAuthAuthenticator {
  constructor(private readonly configuration: JeffConfiguration) {}

  async authenticate(request: IncomingMessage, role: "jeff" | "status_reporter"): Promise<string> {
    const authorization = request.headers.authorization;
    if (!authorization?.startsWith("Bearer ") || authorization.length > 4_103) {
      throw new JeffAuthenticationError();
    }
    try {
      const response = await fetch(new URL("/v1/invoice/identity", this.configuration.processorApi.baseUrl), {
        headers: { authorization },
        signal: AbortSignal.timeout(this.configuration.processorApi.timeoutMs),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new JeffAuthenticationError();
      }
      const reader = response.body?.getReader();
      if (!reader) throw new JeffAuthenticationError();
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.length;
        if (size > 4_096) {
          await reader.cancel();
          throw new JeffAuthenticationError();
        }
        chunks.push(chunk.value);
      }
      const identity = z.object({ clientId: z.string() }).strict().parse(
        JSON.parse(Buffer.concat(chunks).toString("utf8")),
      );
      const allowed = role === "jeff"
        ? this.configuration.clientIds
        : this.configuration.statusReporterClientIds;
      if (!allowed.has(identity.clientId)) throw new JeffAuthenticationError();
      return identity.clientId;
    } catch {
      throw new JeffAuthenticationError();
    }
  }
}

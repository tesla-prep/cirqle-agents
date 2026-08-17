import { createHash } from "node:crypto";

import { InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthTokenVerifier } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { EmployeeMcpAccessRegistry } from "@cirqle/mcp-access-registry";

import type { BearerClient } from "./config.js";

// The SDK rejects an authorization with no expiry, and a configured token has
// none: it is valid until it leaves the configuration. The window is re-derived
// on every request, never reaches the client, and does not shorten the token.
const AUTHORIZATION_WINDOW_SECONDS = 60 * 60;

/**
 * Resolves a configured token to the identity and scopes it was issued for.
 *
 * Lookup is by digest, so the token itself is never compared byte by byte and
 * never has to be held in memory.
 */
export class BearerTokenAuthorization implements OAuthTokenVerifier {
  private readonly clientsByTokenHash: ReadonlyMap<string, BearerClient>;

  constructor(
    clients: readonly BearerClient[],
    private readonly resource: URL,
    private readonly employeeRegistry: EmployeeMcpAccessRegistry,
  ) {
    this.clientsByTokenHash = new Map(
      clients.map(client => [client.tokenHash, client]),
    );
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const client = this.clientsByTokenHash.get(tokenHash);
    if (client) {
      return {
        token,
        clientId: client.clientId,
        scopes: [...client.scopes],
        resource: this.resource,
        expiresAt: Math.floor(Date.now() / 1000) + AUTHORIZATION_WINDOW_SECONDS,
      };
    }

    const employeeEntityId = await this.employeeRegistry.findEntityId(tokenHash);
    if (!employeeEntityId) throw new InvalidTokenError("Invalid access token.");
    return {
      token,
      clientId: employeeEntityId,
      scopes: ["crm.converse"],
      resource: this.resource,
      expiresAt: Math.floor(Date.now() / 1000) + AUTHORIZATION_WINDOW_SECONDS,
      extra: { entityId: employeeEntityId, service: "crm" },
    };
  }
}

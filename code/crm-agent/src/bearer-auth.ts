import { createHash } from "node:crypto";

import { InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthTokenVerifier } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { Client } from "pg";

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
    private readonly registryDatabaseUrl?: string,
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

    const employee = await this.findEmployee(tokenHash);
    if (!employee) throw new InvalidTokenError("Invalid access token.");
    return {
      token,
      clientId: employee.entityId,
      scopes: ["crm.converse"],
      resource: this.resource,
      expiresAt: Math.floor(Date.now() / 1000) + AUTHORIZATION_WINDOW_SECONDS,
      extra: { entityId: employee.entityId, service: "crm" },
    };
  }

  private async findEmployee(
    tokenHash: string,
  ): Promise<{ entityId: string } | null> {
    if (!this.registryDatabaseUrl) return null;
    const client = new Client({ connectionString: this.registryDatabaseUrl });
    try {
      await client.connect();
      const result = await client.query<{ entity_id: string }>(
        `SELECT access.entity_id
           FROM entity_mcp_access access
           JOIN entity_mcp_credentials credential
             ON credential.entity_id = access.entity_id
           JOIN entities entity ON entity.entity_id = access.entity_id
          WHERE access.service = 'crm'
            AND credential.token_digest = $1
            AND 'crm.converse' = ANY(access.scopes)
            AND entity.status = 'active'
            AND entity.entity_type = 'person'
            AND entity.attributes_json ->> 'role' = 'employee'`,
        [tokenHash],
      );
      const entityId = result.rows[0]?.entity_id;
      return entityId ? { entityId } : null;
    } catch {
      throw new InvalidTokenError("MCP access registry is unavailable.");
    } finally {
      await client.end().catch(() => undefined);
    }
  }
}

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import { InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthTokenVerifier } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { RequestHandler } from "express";

import type { ApprovedClient, BearerClient, CrmScope } from "./config.js";

const TOKEN_LIFETIME_SECONDS = 60 * 60;

type StoredToken = {
  clientId: string;
  expiresAt: number;
  resource: URL;
  scopes: string[];
};

function constantTimeEqual(actual: string, expected: string): boolean {
  const actualBytes = Buffer.from(actual);
  const expectedBytes = Buffer.from(expected);
  return (
    actualBytes.length === expectedBytes.length &&
    timingSafeEqual(actualBytes, expectedBytes)
  );
}

function bodyString(
  value: string | string[] | undefined,
): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function expectedResource(value: string | undefined, expected: URL): boolean {
  if (!value) return false;
  try {
    return new URL(value).href === expected.href;
  } catch {
    return false;
  }
}

/**
 * Resolves a presented token to an identity, however the caller obtained it.
 *
 *   client_credentials -> short-lived token minted here, for machine callers
 *   configured bearer  -> long-lived token from deployment configuration, for
 *                         MCP clients driven by a person, which cannot run the
 *                         exchange
 *
 * Both carry the same scopes and produce the same AuthInfo, so nothing below
 * this class knows or cares which door a request came through.
 */
export class ClientCredentialsAuthorization implements OAuthTokenVerifier {
  private readonly tokens = new Map<string, StoredToken>();
  private readonly bearerByTokenHash: ReadonlyMap<string, BearerClient>;

  constructor(
    private readonly clients: readonly ApprovedClient[],
    private readonly resource: URL,
    bearerClients: readonly BearerClient[] = [],
  ) {
    this.bearerByTokenHash = new Map(
      bearerClients.map(client => [client.tokenHash, client]),
    );
  }

  readonly tokenHandler: RequestHandler = (request, response) => {
    const grantType = bodyString(request.body?.grant_type);
    const clientId = bodyString(request.body?.client_id) ?? "";
    const clientSecret = bodyString(request.body?.client_secret) ?? "";
    const resource = bodyString(request.body?.resource);
    const requestedScopes = (bodyString(request.body?.scope) ?? "")
      .split(/\s+/)
      .filter(Boolean);
    const client = this.clients.find(candidate =>
      constantTimeEqual(clientId, candidate.clientId),
    );

    if (grantType !== "client_credentials") {
      response.status(400).json({ error: "unsupported_grant_type" });
      return;
    }
    if (!client || !constantTimeEqual(clientSecret, client.clientSecret)) {
      response.status(401).json({ error: "invalid_client" });
      return;
    }
    if (!expectedResource(resource, this.resource)) {
      response.status(400).json({ error: "invalid_target" });
      return;
    }
    // RFC 6749 3.3: narrow to what this client holds and report the result in
    // the response, rather than rejecting the over-ask. A discovery client asks
    // for everything in scopes_supported, so rejecting would leave a
    // crm.update-only client unable to mint a token at all once a second scope
    // is advertised. Only a request that shares nothing with the client fails.
    const granted: readonly CrmScope[] =
      requestedScopes.length === 0
        ? client.scopes
        : client.scopes.filter(scope => requestedScopes.includes(scope));
    if (granted.length === 0) {
      response.status(400).json({ error: "invalid_scope" });
      return;
    }

    this.removeExpiredTokens();
    const token = randomBytes(32).toString("base64url");
    const expiresAt = Math.floor(Date.now() / 1000) + TOKEN_LIFETIME_SECONDS;
    this.tokens.set(token, {
      clientId: client.clientId,
      expiresAt,
      resource: this.resource,
      scopes: [...granted],
    });
    response.set("Cache-Control", "no-store");
    response.status(200).json({
      access_token: token,
      token_type: "Bearer",
      expires_in: TOKEN_LIFETIME_SECONDS,
      scope: granted.join(" "),
    });
  };

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    this.removeExpiredTokens();
    const stored = this.tokens.get(token);
    if (stored) return { token, ...stored };

    // Looked up by digest, so the configured token itself is never compared
    // byte by byte and never has to be held in memory.
    const bearer = this.bearerByTokenHash.get(
      createHash("sha256").update(token).digest("hex"),
    );
    if (bearer) {
      return {
        token,
        clientId: bearer.clientId,
        scopes: [...bearer.scopes],
        resource: this.resource,
        // The SDK rejects an authorization with no expiry, and a configured
        // token has none: it is valid until it leaves the configuration. The
        // window is re-derived on every request and never reaches the client.
        expiresAt: Math.floor(Date.now() / 1000) + TOKEN_LIFETIME_SECONDS,
      };
    }
    throw new InvalidTokenError("Invalid access token.");
  }

  private removeExpiredTokens(): void {
    const now = Math.floor(Date.now() / 1000);
    for (const [token, value] of this.tokens) {
      if (value.expiresAt <= now) this.tokens.delete(token);
    }
  }
}

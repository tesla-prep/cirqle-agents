import { createHmac, timingSafeEqual } from "node:crypto";

import type { BridgeName } from "../matrix-ids.js";

/**
 * A link that lets one person connect one account without logging into
 * anything: `<public url>/connect/<token>`. The token is signed, so it cannot
 * be edited to point at another account, and it expires.
 */
export type ConnectionToken = string & { readonly brand: "ConnectionToken" };

export interface ConnectionInvite {
  bridge: BridgeName;
  accountName: string;
  expiresAt: Date;
}

export function createConnectionToken(invite: ConnectionInvite, secret: string): ConnectionToken {
  const expires = Math.floor(invite.expiresAt.getTime() / 1000);
  const payload = Buffer.from(`${invite.bridge}:${invite.accountName}.${expires}`).toString("base64url");
  return `${payload}.${sign(payload, secret)}` as ConnectionToken;
}

/** Returns the invite only when the signature matches and it has not expired. */
export function readConnectionToken(
  token: string,
  secret: string,
  now: Date = new Date(),
): ConnectionInvite | undefined {
  const [payload, signature, extra] = token.split(".");
  if (!payload || !signature || extra !== undefined) return undefined;
  const expected = Buffer.from(sign(payload, secret));
  const received = Buffer.from(signature);
  if (expected.length !== received.length || !timingSafeEqual(expected, received)) return undefined;
  const match = Buffer.from(payload, "base64url")
    .toString("utf8")
    .match(/^(whatsapp|telegram):([a-z0-9._-]{1,64})\.([0-9]+)$/);
  if (!match?.[1] || !match[2] || !match[3]) return undefined;
  const expiresAt = new Date(Number(match[3]) * 1000);
  if (expiresAt <= now) return undefined;
  return { bridge: match[1] as BridgeName, accountName: match[2], expiresAt };
}

function sign(payload: string, secret: string): string {
  return createHmac("sha256", secret).update(payload).digest("base64url");
}

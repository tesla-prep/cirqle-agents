import { createHmac, timingSafeEqual } from "node:crypto";

import { z } from "zod";

import type { MatrixContentUri } from "./matrix/matrix-ids.js";

/** A chat file Respond.io may fetch once through a signed link. */
export interface SharedChatFile {
  uri: MatrixContentUri;
  fileName: string;
  mimeType: string | undefined;
}

const linkSchema = z.object({ u: z.string(), n: z.string(), t: z.string().optional(), e: z.number() });

/**
 * `<payload>.<signature>`: the file and when the link expires, signed with the
 * adapter's media secret. Nothing is stored; a link opens exactly one file
 * until it expires, and chat media is never reachable without one.
 */
export function signFileLink(file: SharedChatFile, secret: string, expiresAt: Date): string {
  const payload = Buffer.from(
    JSON.stringify({ u: file.uri, n: file.fileName, ...(file.mimeType ? { t: file.mimeType } : {}), e: expiresAt.getTime() }),
  ).toString("base64url");
  return `${payload}.${signature(payload, secret)}`;
}

export function openFileLink(token: string, secret: string, now: Date): SharedChatFile | undefined {
  const [payload, received] = token.split(".");
  if (!payload || !received) return undefined;
  const expected = Buffer.from(signature(payload, secret));
  if (expected.length !== Buffer.byteLength(received) || !timingSafeEqual(expected, Buffer.from(received))) return undefined;
  const link = linkSchema.safeParse(JSON.parse(Buffer.from(payload, "base64url").toString("utf8")));
  if (!link.success || link.data.e < now.getTime() || !link.data.u.startsWith("mxc://")) return undefined;
  return { uri: link.data.u as MatrixContentUri, fileName: link.data.n, mimeType: link.data.t };
}

function signature(payload: string, secret: string): string {
  return createHmac("sha256", secret).update(payload).digest("base64url");
}

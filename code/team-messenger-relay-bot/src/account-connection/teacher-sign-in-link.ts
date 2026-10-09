import { createHmac, timingSafeEqual } from "node:crypto";

import type { TeacherSignInLink } from "../telegram-numbers/telegram-number-pool.js";
import type { TelegramNumberAccountName } from "../telegram-numbers/telegram-number-records.js";

/**
 * The teacher's link to their number: `<public url>/teacher/<token>`. It names
 * the number and the moment it was issued, so it stops working once the number
 * is taken back or issued to someone else, and it expires. Signed with a key of
 * its own, so a connection link can never be read as one.
 */
export function createTeacherSignInToken(link: TeacherSignInLink, secret: string): string {
  const payload = Buffer.from(
    `teacher:${link.accountName}:${Date.parse(link.issuedAt)}.${Math.floor(link.expiresAt.getTime() / 1000)}`,
  ).toString("base64url");
  return `${payload}.${sign(payload, secret)}`;
}

/** Returns the link only when the signature matches and it has not expired. */
export function readTeacherSignInToken(token: string, secret: string, now: Date = new Date()): TeacherSignInLink | undefined {
  const [payload, signature, extra] = token.split(".");
  if (!payload || !signature || extra !== undefined) return undefined;
  const expected = Buffer.from(sign(payload, secret));
  const received = Buffer.from(signature);
  if (expected.length !== received.length || !timingSafeEqual(expected, received)) return undefined;
  const match = Buffer.from(payload, "base64url").toString("utf8").match(/^teacher:(tg-\d{6,15}):(\d+)\.(\d+)$/);
  if (!match?.[1] || !match[2] || !match[3]) return undefined;
  const expiresAt = new Date(Number(match[3]) * 1000);
  if (expiresAt <= now) return undefined;
  return {
    accountName: match[1] as TelegramNumberAccountName,
    issuedAt: new Date(Number(match[2])).toISOString(),
    expiresAt,
  };
}

function sign(payload: string, secret: string): string {
  return createHmac("sha256", `teacher:${secret}`).update(payload).digest("base64url");
}

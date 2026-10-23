import { createHmac, timingSafeEqual } from "node:crypto";

import type { ConnectedAccountRegistry } from "./connected-account-registry.js";
import type { BridgeLoginStep, BridgeProvisioningClient } from "./account-connection/bridge-provisioning-client.js";
import { accountNamePattern, type MatrixUserId } from "./matrix-ids.js";

/**
 * Brings a WhatsApp account back after WhatsApp ends its linked-device session,
 * with no one at the phone:
 *
 *   bridge marks the login logged out ──> new phone-number login, pairing code
 *        ──> the phone that holds the number asks GET /relink/<token> every minute
 *        ──> a MacroDroid macro types the code into WhatsApp ──> login complete
 *
 * Only logged-out logins are relinked. An account an admin disconnected has no
 * login at all and stays disconnected. Failed attempts back off, so WhatsApp's
 * rate limit on pairing codes is not hit.
 */
export class WhatsAppRelink {
  private readonly attempts = new Map<MatrixUserId, RelinkAttempt>();

  constructor(
    private readonly registry: ConnectedAccountRegistry,
    private readonly provisioning: BridgeProvisioningClient,
  ) {}

  /** Starts a relink for every logged-out WhatsApp account that is due one. */
  async check(now: Date = new Date()): Promise<void> {
    for (const account of await this.registry.list()) {
      if (account.bridge.name !== "whatsapp") continue;
      // Another number connected through the same account does not stop the old one coming back.
      const login = (await this.provisioning.logins(account.ownerId)).find(entry => entry.loggedOut);
      const attempt = this.attempts.get(account.ownerId);
      if (!login?.loggedOut) {
        this.attempts.delete(account.ownerId);
        continue;
      }
      if (!relinkDue(attempt, now)) continue;
      void this.relink(account.ownerId, `+${login.id}`, attempt?.failures ?? 0);
    }
  }

  /**
   * The pairing code the phone should type in now, without the dash, if any.
   * Once handed out it is held back for a while, so the next poll does not
   * reopen WhatsApp while it is still linking; if typing failed, it comes again.
   */
  pendingCode(owner: MatrixUserId, now: Date = new Date()): string | undefined {
    const attempt = this.attempts.get(owner);
    if (!attempt?.code || !codeDue(attempt.codeServedAt, now)) return undefined;
    attempt.codeServedAt = now;
    return attempt.code.replace(/-/g, "");
  }

  isRelinking(owner: MatrixUserId): boolean {
    return this.attempts.get(owner)?.inProgress === true;
  }

  /** Directory deleted the account: a relink waiting for the phone is cancelled, and none starts again. */
  async forget(owner: MatrixUserId): Promise<void> {
    const step = this.attempts.get(owner)?.step;
    this.attempts.delete(owner);
    if (step) await this.provisioning.cancelLogin(owner, step).catch(() => undefined);
  }

  private async relink(owner: MatrixUserId, phoneNumber: string, failures: number): Promise<void> {
    const attempt: RelinkAttempt = { inProgress: true, failures, nextTryAt: new Date(0) };
    this.attempts.set(owner, attempt);
    try {
      const start = await this.provisioning.startLogin(owner, "phone");
      const step = await this.provisioning.continueLogin(owner, start, { phone_number: phoneNumber });
      if (step.type !== "display_and_wait" || step.display_and_wait?.type !== "code" || !step.display_and_wait.data) {
        throw new Error(`unexpected login step ${step.type}`);
      }
      attempt.code = step.display_and_wait.data;
      attempt.step = step;
      console.log(`${owner}: relinking ${phoneNumber}, waiting for the phone to enter the code`);
      const done = await this.provisioning.continueLogin(owner, step);
      if (done.type !== "complete") throw new Error(`unexpected login step ${done.type}`);
      console.log(`${owner}: relinked ${phoneNumber}`);
      this.attempts.delete(owner);
    } catch (error) {
      attempt.failures += 1;
      attempt.nextTryAt = new Date(Date.now() + relinkBackoffMs(attempt.failures));
      console.error(
        `${owner}: relink attempt ${attempt.failures} failed, next at ${attempt.nextTryAt.toISOString()}:`,
        error instanceof Error ? error.message : error,
      );
    } finally {
      attempt.inProgress = false;
      delete attempt.code;
      delete attempt.step;
    }
  }
}

interface RelinkAttempt {
  inProgress: boolean;
  code?: string;
  /** The login step waiting for the code, so a deleted account's relink can be cancelled. */
  step?: BridgeLoginStep;
  codeServedAt?: Date;
  failures: number;
  nextTryAt: Date;
}

const codeResendMs = 3 * 60_000;

export function codeDue(servedAt: Date | undefined, now: Date): boolean {
  return !servedAt || now.getTime() - servedAt.getTime() >= codeResendMs;
}

export function relinkDue(attempt: { inProgress: boolean; nextTryAt: Date } | undefined, now: Date): boolean {
  return !attempt || (!attempt.inProgress && attempt.nextTryAt <= now);
}

/** 5 minutes after the first failure, then 15, then hourly. */
export function relinkBackoffMs(failures: number): number {
  return [5, 15, 60][Math.min(failures, 3) - 1]! * 60_000;
}

/**
 * The address the phone polls: `<public url>/relink/<token>`. It names one
 * WhatsApp account, is signed, and does not expire, because it is typed into
 * the macro once. The payload cannot be read as a connection link.
 */
export function createRelinkToken(accountName: string, secret: string): string {
  const payload = Buffer.from(`relink:whatsapp:${accountName}`).toString("base64url");
  return `${payload}.${sign(payload, secret)}`;
}

export function readRelinkToken(token: string, secret: string): string | undefined {
  const [payload, signature, extra] = token.split(".");
  if (!payload || !signature || extra !== undefined) return undefined;
  const expected = Buffer.from(sign(payload, secret));
  const received = Buffer.from(signature);
  if (expected.length !== received.length || !timingSafeEqual(expected, received)) return undefined;
  const accountName = Buffer.from(payload, "base64url").toString("utf8").match(/^relink:whatsapp:(.+)$/)?.[1];
  return accountName && accountNamePattern.test(accountName) ? accountName : undefined;
}

function sign(payload: string, secret: string): string {
  return createHmac("sha256", `relink:${secret}`).update(payload).digest("base64url");
}

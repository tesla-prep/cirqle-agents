import { createHmac, timingSafeEqual } from "node:crypto";

import { z } from "zod";

import type { ConnectedAccountRegistry } from "./connected-account-registry.js";
import type { BridgeLogin, BridgeLoginStep, BridgeProvisioningClient } from "./account-connection/bridge-provisioning-client.js";
import type { MatrixAppserviceClient } from "./matrix-client.js";
import { accountNamePattern, type ConnectedAccount, type MatrixUserId } from "./matrix-ids.js";
import type { WhatsAppReviewWebhooks } from "./whatsapp-review-webhooks.js";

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
 *
 * A number WhatsApp banned is not relinked at all, and one it restricts not
 * before the restriction ends: the monitoring chat is told once, so that someone
 * presses Request review on the phone. Where the phone registered a MacroDroid
 * webhook, a ban also calls it once, and the macro presses Request review itself:
 *
 *   ban ──> hold, alert, webhook ──> macro: Request review ──> … WhatsApp reviews, an hour or a day
 *       ──> macro sees «This account can now use WhatsApp» ──> POST /relink/<token>/unbanned
 *       ──> one pairing code, typed in as above ──> CONNECTED ──> hold gone
 *
 * Without the macro the number is connected again by hand, with a connection
 * link from Directory. Holds are kept in the relay bot's account data, because
 * after a restart the bridge no longer says why a login logged out.
 */
export class WhatsAppRelink {
  private readonly attempts = new Map<MatrixUserId, RelinkAttempt>();
  private holds: Map<string, Hold> | undefined;

  constructor(
    private readonly registry: ConnectedAccountRegistry,
    private readonly provisioning: BridgeProvisioningClient,
    private readonly client: Pick<MatrixAppserviceClient, "ownAccountData" | "setOwnAccountData">,
    /** Resolves true once the monitoring chat has the message. */
    private readonly alert: (text: string) => Promise<boolean>,
    private readonly reviewWebhooks: Pick<WhatsAppReviewWebhooks, "press" | "forget">,
  ) {}

  /** Starts a relink for every logged-out WhatsApp account that is due one and not held. */
  async check(now: Date = new Date()): Promise<void> {
    const holds = await this.loadHolds();
    for (const account of await this.registry.list()) {
      if (account.bridge.name !== "whatsapp") continue;
      const logins = await this.provisioning.logins(account.ownerId);
      for (const login of logins) {
        await this.updateHold(holds, account, login, now);
        await this.requestReview(holds, account.ownerId, login);
      }
      // Another number connected through the same account does not stop the old one coming back.
      const login = logins.find(entry => entry.loggedOut && (holds.get(entry.id)?.relinkOnce ?? true));
      const attempt = this.attempts.get(account.ownerId);
      if (!login?.loggedOut) {
        this.attempts.delete(account.ownerId);
        continue;
      }
      if (!relinkDue(attempt, now)) continue;
      const hold = holds.get(login.id);
      if (hold) {
        hold.relinkOnce = false;
        await this.saveHolds(holds);
      }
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
    await this.reviewWebhooks.forget(owner);
    if (step) await this.provisioning.cancelLogin(owner, step).catch(() => undefined);
  }

  /**
   * The phone saw WhatsApp lift the ban: each banned number of the account gets
   * one pairing code at the next check, and no more unless the phone says so again.
   * False when none of its numbers is held for a ban.
   */
  async releaseBan(owner: MatrixUserId): Promise<boolean> {
    const holds = await this.loadHolds();
    const banned = (await this.provisioning.logins(owner)).flatMap(login => {
      const hold = holds.get(login.id);
      return hold?.until === null ? [hold] : [];
    });
    if (banned.length === 0) return false;
    for (const hold of banned) hold.relinkOnce = true;
    if (!this.isRelinking(owner)) this.attempts.delete(owner);
    await this.saveHolds(holds);
    return true;
  }

  /** A ban presses Request review through the phone's webhook; once it went through, not again for this ban. */
  private async requestReview(holds: Map<string, Hold>, owner: MatrixUserId, login: BridgeLogin): Promise<void> {
    const hold = holds.get(login.id);
    if (!hold || hold.until !== null || hold.reviewRequested || !(await this.reviewWebhooks.press(owner))) return;
    hold.reviewRequested = true;
    await this.saveHolds(holds);
  }

  /**
   * A ban holds the login until the bridge reports it CONNECTED again (connecting
   * or an error proves nothing), a restriction until it ends; a ban is never
   * shortened by a later restriction. The alert is marked sent only once
   * delivered, so a failed one goes again on the next check, even after the
   * bridge has forgotten the ban.
   */
  private async updateHold(holds: Map<string, Hold>, account: ConnectedAccount, login: BridgeLogin, now: Date): Promise<void> {
    const block = whatsAppBlock(login, now);
    let hold = holds.get(login.id);
    if (block) {
      const until = block.until?.toISOString() ?? null;
      if (!hold || (hold.until !== null && hold.until !== until)) {
        hold = { reason: block.reason, until, alerted: false, reviewRequested: false, relinkOnce: false };
        holds.set(login.id, hold);
        await this.saveHolds(holds);
      }
    } else if (hold && (hold.until !== null || login.state === "CONNECTED")) {
      holds.delete(login.id);
      await this.saveHolds(holds);
      return;
    }
    if (!hold || hold.alerted || !(await this.alert(blockAlert(account, login, hold)))) return;
    hold.alerted = true;
    await this.saveHolds(holds);
  }

  private async loadHolds(): Promise<Map<string, Hold>> {
    if (!this.holds) {
      const stored = await this.client.ownAccountData(holdsEventType);
      this.holds = new Map(Object.entries(stored === undefined ? {} : holdsSchema.parse(stored).logins));
    }
    return this.holds;
  }

  private async saveHolds(holds: Map<string, Hold>): Promise<void> {
    await this.client.setOwnAccountData(holdsEventType, { logins: Object.fromEntries(holds) });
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

/** Logouts that WhatsApp's own code names a ban or a locked account (whatsmeow ConnectFailureReason 402, 403, 406). */
const banErrors: Record<string, string> = {
  "wa-temporary-ban": "временный бан",
  "wa-main-device-gone": "WhatsApp вышел на телефоне: так бывает при бане или смене телефона",
  "wa-unknown-logout": "WhatsApp отключил номер без объяснения причины",
};

const holdsEventType = "com.cirqle.team_messenger.whatsapp_holds";
const holdSchema = z.object({
  /** The bridge's error code for a ban, or `restricted`. */
  reason: z.string(),
  /** When a restriction ends (ISO time); null for a ban. */
  until: z.string().nullable(),
  alerted: z.boolean(),
  /** The phone's webhook took the ban, so its macro is pressing Request review. */
  reviewRequested: z.boolean().default(false),
  /** The phone reported the ban lifted: one pairing code may be asked for. */
  relinkOnce: z.boolean().default(false),
});
const holdsSchema = z.object({ logins: z.record(z.string(), holdSchema) });
type Hold = z.infer<typeof holdSchema>;

/** WhatsApp banned the number (it logged out with a ban's error) or restricts it until a set time. */
export function whatsAppBlock(login: BridgeLogin, now: Date): { reason: string; until?: Date } | undefined {
  if (login.loggedOut && login.error && login.error in banErrors) return { reason: login.error };
  if (login.restrictedUntil && login.restrictedUntil > now) return { reason: "restricted", until: login.restrictedUntil };
  return undefined;
}

function blockAlert(account: ConnectedAccount, login: BridgeLogin, hold: Hold): string {
  const number = `WhatsApp «${account.displayName}» (…${login.id.slice(-4)})`;
  if (hold.until !== null) {
    const until = hold.until.slice(0, 16).replace("T", " ");
    return (
      `${number}: WhatsApp ограничил номер до ${until} UTC: новым людям писать нельзя, связанные устройства могут отключиться. ` +
      "Проверь бан на телефоне: если он там, нажми Request review; ограничение без бана снимется само. " +
      "До его конца коды для привязки не запрашиваю."
    );
  }
  return (
    `${number}: ${banErrors[hold.reason]}. Проверь бан на телефоне, нажми Request review. ` +
    "Коды для привязки больше не запрашиваю; после разбана подключи номер заново ссылкой из Directory."
  );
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

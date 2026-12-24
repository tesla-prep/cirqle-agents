import { createHmac, timingSafeEqual } from "node:crypto";

import { z } from "zod";

import { defaultWhatsAppSettings, type WhatsAppSettings } from "./config.js";
import type { ConnectedAccountRegistry } from "./connected-account-registry.js";
import type { BridgeLogin, BridgeLoginStep, BridgeProvisioningClient } from "./account-connection/bridge-provisioning-client.js";
import type { MatrixAppserviceClient } from "./matrix-client.js";
import { accountNamePattern, type ConnectedAccount, type MatrixUserId } from "./matrix-ids.js";

/** Only a recently polling phone may request a code. Reserve each attempt
 * in Matrix account data before contacting the bridge, including across restarts. */
export class WhatsAppRelink {
  private readonly attempts = new Map<string, RelinkAttempt>();
  private readonly polls = new Map<MatrixUserId, Map<string, number>>();
  private readonly manual = new Map<MatrixUserId, number>();
  private queue = Promise.resolve();
  private checking = false;

  constructor(
    private readonly registry: ConnectedAccountRegistry,
    private readonly provisioning: BridgeProvisioningClient,
    private readonly client: Pick<MatrixAppserviceClient, "ownAccountData" | "setOwnAccountData">,
    private readonly alert: (text: string) => Promise<boolean>,
    private readonly settings: WhatsAppSettings = defaultWhatsAppSettings,
  ) {}

  // One writer for the account-data document. Never wait here for the phone.
  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work);
    this.queue = next.then(() => undefined, () => undefined);
    return next;
  }

  async check(now: Date = new Date()): Promise<void> {
    if (this.checking) return;
    this.checking = true;
    try {
      for (const account of await this.registry.list()) {
        if (account.bridge.name !== "whatsapp") continue;
        await this.checkAccount(account, now).catch((error: Error) => {
          console.error(`${account.ownerId}: could not check WhatsApp relink:`, errorText(error));
        });
      }
    } finally {
      this.checking = false;
    }
  }

  private async checkAccount(account: ConnectedAccount, now: Date): Promise<void> {
    const owner = account.ownerId;
    const logins = await this.provisioning.logins(owner);
    await this.serialize(async () => {
      // Invalidate a pending owner-only code when a second login appears,
      // and stop waiting on a deleted login.
      for (const [id, attempt] of this.attempts) {
        if (attempt.owner === owner && ((!attempt.scope && logins.length !== 1) || !logins.some(item => item.id === id))) {
          await this.cancel(id);
        }
      }
      const data = await this.load();
      for (const login of logins) {
        const id = login.id;
        const poll = this.pollScope(owner, id, logins.length, now);
        const block = whatsAppBlock(login, now);
        const manual = (this.manual.get(owner) ?? 0) > now.getTime();
        let hold = data.logins[id];
        if (block) {
          const until = block.until?.toISOString() ?? null;
          // A temporary restriction must never shorten an existing indefinite hold.
          if (!hold || hold.reason === "manual_relink_required" || (hold.until !== null && hold.until !== until) ||
              (hold.released && until === null && hold.reason !== block.reason)) {
            hold = { reason: block.reason, until, alerted: false, released: false };
            data.logins[id] = hold;
            await this.save(data);
          }
        } else if (!hold && login.loggedOut && poll === undefined && !manual && !this.attempts.has(id)) {
          hold = { reason: "manual_relink_required", until: null, alerted: false, released: false };
          data.logins[id] = hold;
          await this.save(data);
        } else if (hold && (login.state === "CONNECTED" ||
            (hold.reason === "manual_relink_required" && poll !== undefined) ||
            (hold.until !== null && Date.parse(hold.until) <= now.getTime()))) {
          delete data.logins[id];
          hold = undefined;
          await this.save(data);
        }
        if (hold && !hold.alerted && await this.alert(blockAlert(account, login, hold))) {
          hold.alerted = true;
          await this.save(data);
        }
        if (login.state === "CONNECTED" && data.retries?.[id]) {
          delete data.retries[id];
          await this.save(data);
        }
        if (!login.loggedOut || (hold && !hold.released) || (login.restrictedUntil && login.restrictedUntil > now)) {
          await this.cancel(id);
        }
      }
      if (this.isRelinking(owner) || (this.manual.get(owner) ?? 0) > now.getTime()) return;
      const login = logins.find(item => {
        const hold = data.logins[item.id];
        const retry = data.retries?.[item.id];
        return item.loggedOut && (!hold || hold.released) &&
          (!item.restrictedUntil || item.restrictedUntil <= now) &&
          this.pollScope(owner, item.id, logins.length, now) !== undefined &&
          (!retry || retry.count >= this.settings.maxAttempts || relinkDue({ inProgress: false, nextTryAt: new Date(retry.next) }, now));
      });
      if (!login) return;
      const id = login.id;
      const previous = data.retries?.[id];
      if (previous && previous.count >= this.settings.maxAttempts) {
        await this.exhaust(data, account, login);
        return;
      }
      // The pause grows with every attempt; the limit counts only codes that reached the phone (countServed).
      const count = previous?.count ?? 0;
      const tries = (previous?.tries ?? 0) + 1;
      data.retries ??= {};
      data.retries[id] = { count, tries, next: now.getTime() + relinkBackoffMs(tries, this.settings.backoffMs) };
      await this.save(data);
      const scope = this.pollScope(owner, id, logins.length, now);
      if (scope === undefined || (this.manual.get(owner) ?? 0) > now.getTime()) {
        // A manual login may have interrupted the save before any code was requested.
        if (previous) data.retries[id] = previous;
        else delete data.retries[id];
        await this.save(data);
        return;
      }
      const attempt: RelinkAttempt = { owner, scope };
      this.attempts.set(id, attempt);
      void this.relink(account, login, attempt).catch((error: Error) =>
        console.error(`${owner}: could not record WhatsApp relink outcome:`, errorText(error)));
    });
  }

  // Legacy signed links identify an owner only. Never guess which of two phones is polling.
  private pollScope(owner: MatrixUserId, id: string, loginCount: number, now: Date): string | undefined {
    const polls = this.polls.get(owner);
    const fresh = (scope: string) => {
      const at = polls?.get(scope);
      return at !== undefined && at > now.getTime() - this.settings.pollTtlMs;
    };
    if (fresh(id)) return id;
    return loginCount === 1 && fresh("") ? "" : undefined;
  }

  pendingCode(owner: MatrixUserId, now: Date = new Date(), scope = ""): string | undefined {
    const polls = this.polls.get(owner) ?? new Map<string, number>();
    polls.set(scope, now.getTime());
    this.polls.set(owner, polls);
    const [id, attempt] = [...this.attempts].find(([, item]) => item.owner === owner && item.scope === scope) ?? [];
    if (!id || !attempt?.code || !codeDue(attempt.codeServedAt, now, this.settings.codeResendMs)) return undefined;
    if (!attempt.codeServedAt) void this.countServed(owner, id);
    attempt.codeServedAt = now;
    return attempt.code.replace(/-/g, "");
  }

  private countServed(owner: MatrixUserId, id: string): Promise<void> {
    return this.serialize(async () => {
      const data = await this.load();
      const retry = data.retries?.[id];
      if (!retry) return;
      retry.count += 1;
      await this.save(data);
      console.log(`${owner}: relink attempt ${retry.count} of ${this.settings.maxAttempts}, the phone took the code`);
    }).catch((error: Error) => console.error(`${owner}: could not count the relink attempt:`, errorText(error)));
  }

  isRelinking(owner: MatrixUserId): boolean {
    return [...this.attempts.values()].some(item => item.owner === owner);
  }

  private async cancel(id: string): Promise<void> {
    const attempt = this.attempts.get(id);
    this.attempts.delete(id);
    if (attempt?.step) await this.provisioning.cancelLogin(attempt.owner, attempt.step);
  }

  async forget(owner: MatrixUserId): Promise<void> {
    this.polls.delete(owner);
    for (const [id, attempt] of this.attempts) {
      if (attempt.owner === owner) await this.cancel(id);
    }
  }

  async beginManual(owner: MatrixUserId): Promise<void> {
    // Includes abandoned pages. Refresh on each /next, time out after the pairing window.
    const now = Date.now();
    for (const [id, until] of this.manual) if (until <= now) this.manual.delete(id);
    this.manual.set(owner, now + this.settings.manualPauseMs);
    await this.forget(owner);
  }

  async manualConnected(owner: MatrixUserId, login: BridgeLogin): Promise<void> {
    await this.forget(owner);
    if (login.state !== "CONNECTED") return;
    await this.serialize(async () => {
      const data = await this.load();
      if (!data.logins[login.id] && !data.retries?.[login.id]) return;
      if (!login.restrictedUntil || login.restrictedUntil <= new Date()) delete data.logins[login.id];
      delete data.retries?.[login.id];
      await this.save(data);
    });
  }

  async releaseBan(owner: MatrixUserId, loginId?: string): Promise<boolean> {
    const logins = await this.provisioning.logins(owner);
    const id = loginId ?? (logins.length === 1 ? logins[0]!.id : undefined);
    if (!id || !logins.some(login => login.id === id)) return false;
    return this.serialize(async () => {
      const data = await this.load();
      const hold = data.logins[id];
      if (!hold || hold.until !== null || !Object.hasOwn(banErrors, hold.reason)) return false;
      if (!hold.released) {
        hold.released = true;
        await this.save(data);
      }
      return true;
    });
  }

  async holdReason(id: string): Promise<string | undefined> {
    const hold = (await this.load()).logins[id];
    if (!hold || hold.released || (hold.until && Date.parse(hold.until) <= Date.now())) return undefined;
    return hold.reason;
  }

  private async load(): Promise<RelinkState> {
    const stored = await this.client.ownAccountData(holdsEventType);
    return stored === undefined ? { logins: {} } : holdsSchema.parse(stored);
  }

  private async save(data: RelinkState): Promise<void> {
    const { logins, retries } = data;
    await this.client.setOwnAccountData(holdsEventType, retries && Object.keys(retries).length ? { logins, retries } : { logins });
  }

  private async exhaust(data: RelinkState, account: ConnectedAccount, login: BridgeLogin): Promise<void> {
    const hold = { reason: "relink_exhausted", until: null, alerted: false, released: false };
    data.logins[login.id] = hold;
    await this.save(data);
    if (await this.alert(blockAlert(account, login, hold))) {
      hold.alerted = true;
      await this.save(data);
    }
  }

  private async relink(account: ConnectedAccount, login: BridgeLogin, attempt: RelinkAttempt): Promise<void> {
    const { owner } = attempt;
    const id = login.id;
    const current = () => this.attempts.get(id) === attempt;
    try {
      const start = await this.provisioning.startLogin(owner, "phone");
      if (!current()) return await this.provisioning.cancelLogin(owner, start);
      attempt.step = start;
      const step = await this.provisioning.continueLogin(owner, start, { phone_number: "+" + id });
      if (!current()) return await this.provisioning.cancelLogin(owner, step);
      if (step.type !== "display_and_wait" || step.display_and_wait?.type !== "code" || !step.display_and_wait.data) {
        throw new Error("unexpected login step");
      }
      attempt.code = step.display_and_wait.data;
      attempt.step = step;
      console.log(`${owner}: relinking, waiting for the phone to enter the code`);
      const done = await this.provisioning.continueLogin(owner, step);
      if (done.type !== "complete") throw new Error("incomplete login");
      console.log(`${owner}: relinked`);
    } catch (error) {
      if (!current()) return;
      console.error(`${owner}: relink attempt failed${attempt.codeServedAt ? "" : " before the phone took the code"}:`, error instanceof Error ? error.message : error);
      await this.serialize(async () => {
        const data = await this.load();
        if (!current() || (data.retries?.[id]?.count ?? 0) < this.settings.maxAttempts) return;
        await this.exhaust(data, account, login);
      });
    } finally {
      if (current()) this.attempts.delete(id);
    }
  }
}

interface RelinkAttempt {
  scope: string;
  owner: MatrixUserId;
  code?: string;
  step?: BridgeLoginStep;
  codeServedAt?: Date;
}

/** Pause until the operator checks the phone. A rejected login alone does not establish a ban. */
const banErrors: Record<string, string> = {
  "wa-login-rejected": "WhatsApp отклонил вход при подключении (401). Проверьте статус на телефоне",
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
  /** The phone reported the ban lifted: relink as usual until CONNECTED. */
  released: z.boolean().default(false),
});
const holdsSchema = z.object({
  logins: z.record(z.string(), holdSchema),
  retries: z.record(z.string(), z.object({
    count: z.number().int().nonnegative(),
    tries: z.number().int().nonnegative().default(0),
    next: z.number().int(),
  })).optional(),
});
type RelinkState = z.infer<typeof holdsSchema>;
type Hold = z.infer<typeof holdSchema>;

/** WhatsApp banned the number (it logged out with a ban's error) or restricts it until a set time. */
export function whatsAppBlock(login: BridgeLogin, now: Date): { reason: string; until?: Date } | undefined {
  if (login.loggedOut && login.error && Object.hasOwn(banErrors, login.error)) return { reason: login.error };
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
  if (hold.reason === "manual_relink_required") {
    return `${number}. Нет опроса с телефона для этого номера. Проверьте WhatsApp и подключите номер вручную через Directory.`;
  }
  if (hold.reason === "relink_exhausted") {
    return `${number}. Исчерпан лимит попыток автопривязки. Подключите номер вручную через Directory.`;
  }
  return `${number}. ${banErrors[hold.reason] ?? "Вход приостановлен"}. Автопривязка остановлена. Проверьте WhatsApp на телефоне и доступность Request review.`;
}

function errorText(error: Error): string {
  return error.message;
}

export function codeDue(servedAt: Date | undefined, now: Date, codeResendMs = defaultWhatsAppSettings.codeResendMs): boolean {
  return !servedAt || now.getTime() - servedAt.getTime() >= codeResendMs;
}

export function relinkDue(attempt: { inProgress: boolean; nextTryAt: Date } | undefined, now: Date): boolean {
  return !attempt || (!attempt.inProgress && attempt.nextTryAt <= now);
}

/** Reuse the last delay if the attempt limit is longer than the schedule. */
export function relinkBackoffMs(failures: number, delays = defaultWhatsAppSettings.backoffMs): number {
  return delays[Math.min(failures, delays.length) - 1]!;
}

/**
 * The address the phone polls: `<public url>/relink/<token>`. It names one
 * WhatsApp account, is signed, and does not expire, because it is typed into
 * the macro once. The payload cannot be read as a connection link.
 */
export function createRelinkToken(accountName: string, secret: string, loginId?: string): string {
  const payload = Buffer.from(`relink:whatsapp:${accountName}${loginId ? ":" + loginId : ""}`).toString("base64url");
  return `${payload}.${sign(payload, secret)}`;
}

export function readRelinkToken(token: string, secret: string): { accountName: string; loginId?: string } | undefined {
  const [payload, signature, extra] = token.split(".");
  if (!payload || !signature || extra !== undefined) return undefined;
  const expected = Buffer.from(sign(payload, secret));
  const received = Buffer.from(signature);
  if (expected.length !== received.length || !timingSafeEqual(expected, received)) return undefined;
  const match = Buffer.from(payload, "base64url").toString("utf8").match(/^relink:whatsapp:([^:]+)(?::(\d{7,15}))?$/);
  if (!match?.[1] || !accountNamePattern.test(match[1])) return undefined;
  return { accountName: match[1], ...(match[2] && { loginId: match[2] }) };
}

function sign(payload: string, secret: string): string {
  return createHmac("sha256", `relink:${secret}`).update(payload).digest("base64url");
}

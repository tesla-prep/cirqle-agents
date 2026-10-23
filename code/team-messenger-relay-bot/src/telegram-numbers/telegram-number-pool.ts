import { MtArgumentError, tl } from "@mtcute/core";

import type { ConnectedAccountRegistry } from "../connected-account-registry.js";
import { inboxIdOf, type InboxReaderRegistry } from "../inbox-readers.js";
import { accountOwnerId, parseAccountOwnerId, type MatrixUserId } from "../matrix-ids.js";
import { staffUserId } from "../team-staff-registry.js";
import type { BridgeProvisioningClient } from "../account-connection/bridge-provisioning-client.js";
import type { TelegramLoginCodes } from "./telegram-login-codes.js";
import {
  telegramNumberAccountName,
  type TelegramNumberAccountName,
  type TelegramNumberRecord,
  type TelegramNumberRecords,
} from "./telegram-number-records.js";
import {
  newCloudPassword,
  openTelegramNumberSecrets,
  sealTelegramNumberSecrets,
  type TelegramNumberSecrets,
} from "./telegram-number-secrets.js";
import {
  newTeacherDevice,
  teacherDevices,
  telegramNumberStatus,
  type TelegramNumberObservation,
  type TelegramNumberStatus,
} from "./telegram-number-status.js";
import {
  CloudPasswordUnknownError,
  signInServiceSession,
  TelegramServiceConnection,
  TelegramSessionRevokedError,
  TelegramSessionTooFreshError,
  type TelegramApp,
} from "./telegram-service-session.js";
import {
  freeNumberDisplayName,
  freeNumberProfile,
  teacherProfile,
  teacherUsernameCandidates,
} from "./telegram-teacher-profile.js";

/** A number as Directory shows it. */
export interface TelegramNumberView {
  accountName: TelegramNumberAccountName;
  phone: string;
  status: TelegramNumberStatus;
  teacher: { uid: string; name: string; linkExpiresAt: string; signedInAt: string | null } | null;
  /** Parents open t.me/<username>. */
  username: string | null;
  /** People's devices signed in to the account (not the bridge). */
  devices: { name: string; since: string }[];
  /** While taking back: when Telegram lets the server end the teacher's devices. */
  endsDevicesAt: string | null;
  /** Why the service session could not sign in. */
  problem: string | null;
}

/** What the teacher's sign-in page shows. */
export type TeacherSignInView =
  | { state: "ready" }
  | { state: "signing-in"; phone: string; code: string | null }
  | { state: "done" }
  | { state: "closed" }
  | { state: "unavailable" };

/** The number a teacher signs in to, and how long their link works. */
export interface TeacherSignInLink {
  accountName: TelegramNumberAccountName;
  issuedAt: string;
  expiresAt: Date;
}

export class TelegramNumberPoolError extends Error {}

const day = 24 * 3_600_000;
/** The cloud password stays off for at most this long after the teacher presses Start. */
const signInWindowMs = 3_600_000;
const signInPollMs = 10_000;

interface SetupAttempt {
  inProgress: boolean;
  failures: number;
  nextTryAt: number;
  error?: string;
}

/**
 * The teacher number pool. Each number has two Telegram sessions on the server:
 * the bridge's, which shows the chats in Element, and a service session, which
 * does what the bridge cannot (profile, cloud password, other people's devices):
 *
 *   admin adds number ──QR──> bridge session ──code via chat 777000──> service session, cloud password set: free
 *   Directory "issue"  ──> profile, username, photo of the teacher; teacher reads the number's chats; link for the teacher
 *   teacher "Start"    ──> password off ──> code shown on the page ──> teacher signs in ──> password back
 *   Directory "take back" ──> school profile; teacher no longer reads its chats; devices ended (24 h after the service session signed in)
 *
 * Telegram calls for one number run one at a time; the list itself is in TelegramNumberRecords.
 */
export class TelegramNumberPool {
  private readonly observations = new Map<TelegramNumberAccountName, TelegramNumberObservation>();
  private readonly setupAttempts = new Map<TelegramNumberAccountName, SetupAttempt>();
  private readonly bridgeAttempts = new Map<TelegramNumberAccountName, SetupAttempt>();
  private readonly signInWatchers = new Set<TelegramNumberAccountName>();
  private readonly numberQueues = new Map<TelegramNumberAccountName, Promise<void>>();

  constructor(
    private readonly options: {
      records: TelegramNumberRecords;
      accounts: ConnectedAccountRegistry;
      readers: InboxReaderRegistry;
      provisioning: BridgeProvisioningClient;
      loginCodes: TelegramLoginCodes;
      app: TelegramApp;
      secretsKey: Buffer;
      serverName: string;
      /** The school's emblem, for free numbers and teachers without a photo. */
      logo: Uint8Array;
      /** The account list changed: rename the account's space in Element. */
      onAccountsChanged: () => void;
    },
  ) {}

  /** Adds a number registered in Telegram; the admin then connects it by QR code. */
  async add(phone: string, cloudPassword: string | undefined): Promise<TelegramNumberAccountName> {
    const normalized = `+${phone.replace(/\D/g, "")}`;
    if (!/^\+\d{7,15}$/.test(normalized)) throw new TelegramNumberPoolError("Номер в международном формате, например +447700900123.");
    const accountName = telegramNumberAccountName(normalized);
    const sealed = cloudPassword ? this.seal({ session: null, cloudPassword }) : undefined;
    const record = await this.options.records.update(accountName, existing => {
      if (!existing) return { accountName, phone: normalized, secrets: sealed };
      // A retry after "the account has a cloud password": take the password the admin gave.
      return sealed && !existing.serviceSessionSince ? { ...existing, secrets: sealed } : existing;
    });
    this.setupAttempts.delete(accountName);
    await this.options.accounts.register({
      bridge: "telegram",
      accountName,
      displayName: record?.teacher ? teacherName(record.teacher) : freeNumberDisplayName(normalized),
    });
    this.accountConnected(this.ownerOf(accountName));
    return accountName;
  }

  async list(): Promise<TelegramNumberView[]> {
    const views: TelegramNumberView[] = [];
    for (const record of await this.options.records.list()) views.push(this.view(record, await this.observation(record)));
    return views;
  }

  async forTeacher(uid: string): Promise<TelegramNumberView | undefined> {
    const record = (await this.options.records.list()).find(entry => entry.teacher?.uid === uid);
    return record && this.view(record, await this.observation(record));
  }

  /** Gives the teacher a free number under their name; they sign in through the returned link. */
  async issue(
    uid: string,
    teacher: { firstName: string; lastName: string; photo: Uint8Array | undefined },
    linkValidHours: number,
  ): Promise<TeacherSignInLink> {
    const records = await this.options.records.list();
    if (records.some(record => record.teacher?.uid === uid)) throw new TelegramNumberPoolError("У сотрудника уже есть номер.");
    for (const candidate of records) {
      if (this.statusOf(candidate, await this.observation(candidate)) !== "free") continue;
      const link = await this.inNumberQueue(candidate.accountName, async () => {
        const record = await this.options.records.get(candidate.accountName);
        if (!record || this.statusOf(record, await this.observation(record)) !== "free") return undefined;
        await this.withService(record, async connection => {
          await connection.setProfile(teacherProfile(teacher));
          await connection.setUsername(teacherUsernameCandidates(teacher));
          await connection.replacePhoto(teacher.photo ?? this.options.logo);
        }).catch(error => {
          throw new TelegramNumberPoolError(`Telegram не принял профиль учителя на ${record.phone}: ${describe(error)}`);
        });
        const issuedAt = new Date();
        const expiresAt = new Date(issuedAt.getTime() + linkValidHours * 3_600_000);
        await this.options.records.update(record.accountName, current => current && {
          ...current,
          teacher: { uid, firstName: teacher.firstName, lastName: teacher.lastName, issuedAt: issuedAt.toISOString(), linkExpiresAt: expiresAt.toISOString() },
          // The registration phone or anyone else still signed in goes once Telegram allows.
          endDevicesBefore: issuedAt.toISOString(),
          takenBackAt: undefined,
        });
        await this.options.accounts.register({ bridge: "telegram", accountName: record.accountName, displayName: teacherName(teacher) });
        await this.setTeacherReads(record.accountName, uid, true);
        this.options.onAccountsChanged();
        console.log(`${record.phone} issued to ${uid}`);
        return { accountName: record.accountName, issuedAt: issuedAt.toISOString(), expiresAt };
      });
      if (link) {
        await this.refresh(link.accountName);
        return link;
      }
    }
    throw new TelegramNumberPoolError("Нет свободных номеров: добавьте номер в разделе «Telegram».");
  }

  /**
   * A new link for the teacher: the first one expired, they signed out, or they
   * want another device. The page offers Start again, since signing in on a new
   * device needs the cloud password off once more.
   */
  async renewTeacherLink(uid: string, validHours: number): Promise<TeacherSignInLink> {
    const record = (await this.options.records.list()).find(entry => entry.teacher?.uid === uid);
    if (!record?.teacher) throw new TelegramNumberPoolError("У сотрудника нет номера.");
    const expiresAt = new Date(Date.now() + validHours * 3_600_000);
    await this.options.records.update(record.accountName, current =>
      current?.teacher
        ? { ...current, teacher: { ...current.teacher, linkExpiresAt: expiresAt.toISOString(), signedInAt: undefined } }
        : current,
    );
    return { accountName: record.accountName, issuedAt: record.teacher.issuedAt, expiresAt };
  }

  /** Issued to a teacher, so Directory may not delete it before taking it back. */
  async isIssued(accountName: TelegramNumberAccountName): Promise<boolean> {
    return Boolean((await this.options.records.get(accountName))?.teacher);
  }

  /**
   * Directory deleted the number's inbox (inbox-deletion.ts): the service
   * session signs out of Telegram if it still can, and the record goes with its
   * session and cloud password, so the periodic check never signs it in again.
   */
  async remove(accountName: TelegramNumberAccountName): Promise<void> {
    await this.inNumberQueue(accountName, async () => {
      const record = await this.options.records.get(accountName);
      if (!record) return;
      if (record.teacher) throw new TelegramNumberPoolError("Take the number back from the teacher before deleting it.");
      if (record.serviceSessionSince) {
        await this.withService(record, connection => connection.signOut()).catch(error =>
          console.error(`${record.phone}: signing the service session out failed`, describe(error)),
        );
      }
      await this.options.records.update(accountName, () => undefined);
      console.log(`${record.phone} deleted from the pool`);
    });
    this.observations.delete(accountName);
    this.setupAttempts.delete(accountName);
    this.bridgeAttempts.delete(accountName);
  }

  /** Takes the number back: the school profile returns, and the teacher's devices are ended. */
  async takeBack(uid: string): Promise<boolean> {
    const found = (await this.options.records.list()).find(entry => entry.teacher?.uid === uid);
    if (!found) return false;
    await this.inNumberQueue(found.accountName, async () => {
      const takenBackAt = new Date().toISOString();
      const record = await this.options.records.update(found.accountName, current =>
        current && { ...current, teacher: undefined, takenBackAt, endDevicesBefore: takenBackAt },
      );
      if (!record) return;
      await this.options.accounts.register({ bridge: "telegram", accountName: record.accountName, displayName: freeNumberDisplayName(record.phone) });
      await this.setTeacherReads(record.accountName, uid, false);
      this.options.onAccountsChanged();
      console.log(`${record.phone} taken back from ${uid}`);
      // The number is taken back in the list even if Telegram fails now; the periodic check ends the devices.
      await this.withService(record, async (connection, secrets) => {
        await this.restoreCloudPassword(connection, secrets);
        await connection.setProfile(freeNumberProfile);
        await connection.replacePhoto(this.options.logo);
      }).catch(error => console.error(`${record.phone}: resetting the profile failed`, describe(error)));
      await this.endOldDevices(record.accountName).catch(error => console.error(`${record.phone}: ending devices failed`, describe(error)));
    });
    await this.refresh(found.accountName);
    return true;
  }

  /** What the teacher's page shows now; `issuedAt` ties the link to this issue of the number. */
  async teacherSignIn(link: TeacherSignInLink): Promise<TeacherSignInView> {
    const record = await this.options.records.get(link.accountName);
    const teacher = record?.teacher;
    if (!record || !teacher || teacher.issuedAt !== link.issuedAt) return { state: "closed" };
    if (teacher.signedInAt) return { state: "done" };
    if (!teacher.signInOpenedAt) return { state: "ready" };
    const code = await this.options.loginCodes.latest(this.ownerOf(record.accountName), new Date(teacher.signInOpenedAt));
    return { state: "signing-in", phone: record.phone, code: code ?? null };
  }

  /** The teacher pressed Start: the cloud password goes off until they sign in, at most an hour. */
  async startTeacherSignIn(link: TeacherSignInLink): Promise<TeacherSignInView> {
    const opened = await this.inNumberQueue(link.accountName, async () => {
      const record = await this.options.records.get(link.accountName);
      const teacher = record?.teacher;
      if (!record || teacher?.issuedAt !== link.issuedAt || teacher.signedInAt || teacher.signInOpenedAt) return true;
      try {
        await this.withService(record, async (connection, secrets) => {
          const password = await connection.cloudPasswordState(secrets.cloudPassword);
          if (password === "foreign") throw new Error("the account has a cloud password the server does not know");
          if (password === "ours" && secrets.cloudPassword) await connection.removeCloudPassword(secrets.cloudPassword);
        });
      } catch (error) {
        console.error(`${record.phone}: opening the teacher's sign-in failed`, describe(error));
        return false;
      }
      await this.options.records.update(record.accountName, current =>
        current?.teacher ? { ...current, teacher: { ...current.teacher, signInOpenedAt: new Date().toISOString() } } : current,
      );
      console.log(`${record.phone}: ${teacher.uid} is signing in, cloud password off`);
      return true;
    });
    if (!opened) return { state: "unavailable" };
    this.watchTeacherSignIn(link.accountName);
    return this.teacherSignIn(link);
  }

  /**
   * The stored cloud password of a pool number, so the bridge's connection page
   * fills it in itself instead of asking the person who scans the QR code.
   */
  async cloudPasswordFor(owner: MatrixUserId): Promise<string | undefined> {
    const parsed = parseAccountOwnerId(owner, this.options.serverName);
    if (parsed?.bridge !== "telegram") return undefined;
    const record = await this.options.records.get(parsed.accountName as TelegramNumberAccountName);
    return (record && this.open(record).cloudPassword) ?? undefined;
  }

  /** The number's current cloud password, for Directory's «Показать облачный пароль»; null until the server set one. */
  async cloudPasswordOf(accountName: TelegramNumberAccountName): Promise<string | null> {
    const record = await this.options.records.get(accountName);
    if (!record) throw new TelegramNumberPoolError("Номер не найден.");
    return this.open(record).cloudPassword;
  }

  /** The bridge logged an account in: if it is a pool number, its service session signs in right away. */
  accountConnected(owner: MatrixUserId): void {
    const parsed = parseAccountOwnerId(owner, this.options.serverName);
    if (parsed?.bridge !== "telegram" || !parsed.accountName.startsWith("tg-")) return;
    const accountName = parsed.accountName as TelegramNumberAccountName;
    void this.inNumberQueue(accountName, () => this.maintain(accountName)).catch(error =>
      console.error(`${accountName}: maintenance failed`, describe(error)),
    );
  }

  /**
   * Periodic: signs service sessions in, refreshes what Directory shows, puts
   * the cloud password back, ends old devices once Telegram allows, and resumes
   * sign-in windows after a restart.
   */
  async check(): Promise<void> {
    for (const record of await this.options.records.list()) {
      await this.inNumberQueue(record.accountName, () => this.maintain(record.accountName)).catch(error =>
        console.error(`${record.phone}: maintenance failed`, describe(error)),
      );
    }
  }

  private async maintain(accountName: TelegramNumberAccountName): Promise<void> {
    let record = await this.options.records.get(accountName);
    if (!record) return;
    if (!record.serviceSessionSince) {
      await this.signInService(record);
      record = await this.options.records.get(accountName);
      if (!record) return;
    }
    const observation = await this.observe(record);
    if (!record.serviceSessionSince || !observation.serviceSessionAlive) return;
    if (!observation.bridgeConnected) {
      await this.reconnectBridge(record);
      return;
    }
    const teacher = record.teacher;
    if (teacher?.signInOpenedAt && !teacher.signedInAt) {
      this.watchTeacherSignIn(accountName);
      return;
    }
    if (observation.cloudPassword === "none") {
      await this.withService(record, (connection, secrets) => this.restoreCloudPassword(connection, secrets));
    }
    if (record.endDevicesBefore) await this.endOldDevices(accountName);
  }

  /**
   * Signs the service session in with a code the bridge session receives, sets
   * a cloud password only the server knows, and hides the number from everyone.
   * Failures back off 5, 15, then 60 minutes, like WhatsApp relinking.
   */
  private async signInService(record: TelegramNumberRecord): Promise<void> {
    const attempt = this.setupAttempts.get(record.accountName);
    if (attempt && (attempt.inProgress || attempt.nextTryAt > Date.now())) return;
    const owner = this.ownerOf(record.accountName);
    const [login] = await this.options.provisioning.logins(owner);
    if (!login || login.loggedOut) return;
    const current: SetupAttempt = { inProgress: true, failures: attempt?.failures ?? 0, nextTryAt: 0 };
    this.setupAttempts.set(record.accountName, current);
    try {
      const stored = record.secrets ? this.open(record) : { session: null, cloudPassword: null };
      const session = await signInServiceSession(
        this.options.app,
        record.phone,
        since => this.options.loginCodes.latest(owner, since),
        stored.cloudPassword,
      );
      const secrets = { session, cloudPassword: stored.cloudPassword ?? newCloudPassword() };
      const signedInAt = new Date().toISOString();
      const updated = await this.options.records.update(record.accountName, existing => existing && {
        ...existing,
        secrets: this.seal(secrets),
        serviceSessionSince: signedInAt,
        // A free number keeps nobody else: the phone it was registered on goes once Telegram allows.
        endDevicesBefore: existing.teacher ? existing.endDevicesBefore : signedInAt,
      });
      if (updated) {
        await this.withService(updated, async connection => {
          await this.restoreCloudPassword(connection, secrets);
          await connection.hidePhoneNumber();
          if (!updated.teacher) {
            await connection.setProfile(freeNumberProfile);
            await connection.replacePhoto(this.options.logo);
          }
        });
      }
      this.setupAttempts.delete(record.accountName);
      console.log(`${record.phone}: service session signed in`);
    } catch (error) {
      current.failures += 1;
      current.nextTryAt = Date.now() + [5, 15, 60][Math.min(current.failures, 3) - 1]! * 60_000;
      current.error = error instanceof CloudPasswordUnknownError
        ? "У аккаунта есть облачный пароль: добавьте номер ещё раз и укажите его."
        : error instanceof tl.RpcError && error.is("PASSWORD_HASH_INVALID")
          ? "Облачный пароль не подошёл: добавьте номер ещё раз с правильным паролем."
          : `Служебная сессия не вошла: ${describe(error)}`;
      console.error(`${record.phone}: service session sign-in failed`, describe(error));
    } finally {
      current.inProgress = false;
    }
  }

  /**
   * Logs the bridge back in when Telegram ended its session, with no QR code
   * and no person: the code goes to the service session, which reads it, and
   * the cloud password is the stored one.
   *
   *   bridge phone login ──> number ──> Telegram sends a code to the account's sessions
   *        ──> service session reads it (chat 777000) ──> code ──> cloud password ──> logged in
   *
   * Needed because a session that signed in by scanning a QR code ends together
   * with the device that showed it: ending the registration phone ends the bridge.
   * Failures back off 5, 15, then 60 minutes.
   */
  private async reconnectBridge(record: TelegramNumberRecord): Promise<void> {
    const attempt = this.bridgeAttempts.get(record.accountName);
    if (attempt && (attempt.inProgress || attempt.nextTryAt > Date.now())) return;
    const current: SetupAttempt = { inProgress: true, failures: attempt?.failures ?? 0, nextTryAt: 0 };
    this.bridgeAttempts.set(record.accountName, current);
    const owner = this.ownerOf(record.accountName);
    const provisioning = this.options.provisioning;
    try {
      const secrets = this.open(record);
      const since = new Date(Date.now() - 5_000);
      let step = await provisioning.startLogin(owner, "phone");
      for (let round = 0; round < 5 && step.type !== "complete"; round++) {
        if (step.type !== "user_input" || !step.user_input) throw new Error(`unexpected login step ${step.type}`);
        const values: Record<string, string> = {};
        for (const field of step.user_input.fields) {
          if (field.type === "phone_number") values[field.id] = record.phone;
          else if (field.type === "password" && secrets.cloudPassword) values[field.id] = secrets.cloudPassword;
          else if (/code/.test(field.type) || /code/.test(field.id)) values[field.id] = await this.waitForLoginCode(record, since);
          else throw new Error(`unexpected login field ${field.type}`);
        }
        step = await provisioning.continueLogin(owner, step, values);
      }
      if (step.type !== "complete") throw new Error(`login did not complete, last step ${step.type}`);
      this.bridgeAttempts.delete(record.accountName);
      console.log(`${record.phone}: bridge logged back in`);
      this.accountConnected(owner);
    } catch (error) {
      current.failures += 1;
      current.nextTryAt = Date.now() + [5, 15, 60][Math.min(current.failures, 3) - 1]! * 60_000;
      current.error = `Мост не переподключился: ${describe(error)}`;
      console.error(`${record.phone}: bridge reconnect failed`, describe(error));
    } finally {
      current.inProgress = false;
    }
  }

  /** The login code Telegram sent after `since`, read by the service session; two minutes at most. */
  private async waitForLoginCode(record: TelegramNumberRecord, since: Date): Promise<string> {
    return this.withService(record, async connection => {
      for (let attempt = 0; attempt < 40; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 3_000));
        const code = await connection.latestLoginCode(since);
        if (code) return code;
      }
      throw new Error("the login code did not reach the service session within 2 minutes");
    });
  }

  /**
   * Waits for the teacher's device with one connection open, checking every 10
   * seconds, then confirms that device and puts the cloud password back. Ends
   * after an hour, or when the number was taken back meanwhile.
   */
  private watchTeacherSignIn(accountName: TelegramNumberAccountName): void {
    if (this.signInWatchers.has(accountName)) return;
    this.signInWatchers.add(accountName);
    const watch = async () => {
      const record = await this.options.records.get(accountName);
      if (!record?.teacher?.signInOpenedAt) return;
      await this.withService(record, async (connection, secrets) => {
        for (;;) {
          const teacher = (await this.options.records.get(accountName))?.teacher;
          if (!teacher?.signInOpenedAt || teacher.signedInAt) return;
          const openedAt = new Date(teacher.signInOpenedAt);
          const device = newTeacherDevice(await connection.devices(), openedAt);
          if (device || Date.now() - openedAt.getTime() >= signInWindowMs) {
            if (device) await connection.confirmDevice(device).catch(error => console.error(`${record.phone}: confirming the teacher's device failed`, describe(error)));
            await this.restoreCloudPassword(connection, secrets);
            await this.options.records.update(accountName, current =>
              current?.teacher?.issuedAt === teacher.issuedAt
                ? { ...current, teacher: { ...current.teacher, signInOpenedAt: undefined, signedInAt: device ? new Date().toISOString() : undefined } }
                : current,
            );
            console.log(`${record.phone}: ${device ? `${teacher.uid} signed in on ${device.name}` : "sign-in window closed"}, cloud password back`);
            return;
          }
          await new Promise(resolve => setTimeout(resolve, signInPollMs));
        }
      });
      await this.observe((await this.options.records.get(accountName)) ?? record);
    };
    void watch()
      .catch(error => console.error(`${accountName}: watching the teacher's sign-in failed`, describe(error)))
      .finally(() => this.signInWatchers.delete(accountName));
  }

  /** Sets the stored cloud password if the account has none; someone else's password is left for Directory to show. */
  private async restoreCloudPassword(connection: TelegramServiceConnection, secrets: TelegramNumberSecrets): Promise<void> {
    if (!secrets.cloudPassword || (await connection.cloudPasswordState(secrets.cloudPassword)) !== "none") return;
    await connection.enableCloudPassword(secrets.cloudPassword).catch(error => {
      // Set meanwhile, by another call of ours or by the teacher; the next observation tells which.
      if (!(error instanceof MtArgumentError)) throw error;
    });
  }

  /** Ends people's devices that signed in before `endDevicesBefore`, once the service session is a day old. */
  private async endOldDevices(accountName: TelegramNumberAccountName): Promise<void> {
    const record = await this.options.records.get(accountName);
    const endDevicesBefore = record?.endDevicesBefore;
    if (!record || !endDevicesBefore) return;
    const before = Date.parse(endDevicesBefore);
    const done = await this.withService(record, async connection => {
      for (const device of await connection.devices()) {
        if (device.ours || device.createdAt.getTime() >= before) continue;
        try {
          await connection.endDevice(device);
          console.log(`${record.phone}: ended ${device.name}`);
        } catch (error) {
          if (error instanceof TelegramSessionTooFreshError) return false;
          throw error;
        }
      }
      return true;
    });
    if (done) {
      await this.options.records.update(accountName, current =>
        current && current.endDevicesBefore === endDevicesBefore ? { ...current, endDevicesBefore: undefined, takenBackAt: undefined } : current,
      );
    }
  }

  private async observation(record: TelegramNumberRecord): Promise<TelegramNumberObservation> {
    return this.observations.get(record.accountName) ?? (await this.observe(record));
  }

  private async refresh(accountName: TelegramNumberAccountName): Promise<void> {
    const record = await this.options.records.get(accountName);
    if (record) await this.observe(record).catch(error => console.error(`${record.phone}: observing failed`, describe(error)));
  }

  private async observe(record: TelegramNumberRecord): Promise<TelegramNumberObservation> {
    const [login] = await this.options.provisioning.logins(this.ownerOf(record.accountName));
    const previous = this.observations.get(record.accountName);
    const observation: TelegramNumberObservation = {
      bridgeConnected: Boolean(login && !login.loggedOut),
      serviceSessionAlive: false,
      frozen: false,
      cloudPassword: "none",
      devices: [],
      username: previous?.username ?? null,
    };
    if (record.serviceSessionSince) {
      try {
        await this.withService(record, async (connection, secrets) => {
          observation.devices = await connection.devices();
          observation.cloudPassword = await connection.cloudPasswordState(secrets.cloudPassword);
          observation.frozen = await connection.isFrozen();
          observation.username = await connection.username();
          observation.serviceSessionAlive = true;
        });
      } catch (error) {
        if (tl.RpcError.is(error, "FROZEN_METHOD_INVALID")) {
          Object.assign(observation, { serviceSessionAlive: true, frozen: true });
        } else if (!(error instanceof TelegramSessionRevokedError)) {
          // A network error says nothing about the account: keep what was seen last.
          console.error(`${record.phone}: observing failed`, describe(error));
          if (previous) return previous;
          observation.serviceSessionAlive = true;
        }
      }
    }
    this.observations.set(record.accountName, observation);
    return observation;
  }

  /** Opens the service session for one batch of calls; when Telegram ended it, it is forgotten and signed in again later. */
  private async withService<Outcome>(
    record: TelegramNumberRecord,
    work: (connection: TelegramServiceConnection, secrets: TelegramNumberSecrets) => Promise<Outcome>,
  ): Promise<Outcome> {
    const secrets = this.open(record);
    if (!secrets.session) throw new Error("the number has no service session yet");
    const connection = await TelegramServiceConnection.open(this.options.app, secrets.session);
    try {
      return await work(connection, secrets);
    } catch (error) {
      if (error instanceof TelegramSessionRevokedError) {
        console.error(`${record.phone}: Telegram ended the service session (${error.message})`);
        await this.options.records.update(record.accountName, current =>
          current && { ...current, serviceSessionSince: undefined, secrets: this.seal({ session: null, cloudPassword: secrets.cloudPassword }) },
        );
      }
      throw error;
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  private view(record: TelegramNumberRecord, observation: TelegramNumberObservation): TelegramNumberView {
    const status = this.statusOf(record, observation);
    const teacher = record.teacher;
    const people = teacher ? teacherDevices(record, observation) : observation.devices.filter(device => !device.ours);
    return {
      accountName: record.accountName,
      phone: record.phone,
      status,
      teacher: teacher
        ? { uid: teacher.uid, name: teacherName(teacher), linkExpiresAt: teacher.linkExpiresAt, signedInAt: teacher.signedInAt ?? null }
        : null,
      username: observation.username,
      devices: people.map(device => ({ name: device.name, since: device.createdAt.toISOString() })),
      endsDevicesAt:
        status === "taking-back" && record.serviceSessionSince
          ? new Date(Date.parse(record.serviceSessionSince) + day).toISOString()
          : null,
      problem: this.setupAttempts.get(record.accountName)?.error ?? this.bridgeAttempts.get(record.accountName)?.error ?? null,
    };
  }

  private statusOf(record: TelegramNumberRecord, observation: TelegramNumberObservation): TelegramNumberStatus {
    return telegramNumberStatus(record, observation, Boolean(this.setupAttempts.get(record.accountName)?.error));
  }

  /** The teacher reads their number's chats; admins choose its other readers in Directory. */
  private async setTeacherReads(accountName: TelegramNumberAccountName, uid: string, reads: boolean): Promise<void> {
    const teacher = staffUserId(uid, this.options.serverName);
    if (teacher) await this.options.readers.setReader(inboxIdOf("telegram", accountName), teacher, reads);
  }

  private ownerOf(accountName: string): MatrixUserId {
    return accountOwnerId("telegram", accountName, this.options.serverName);
  }

  private open(record: TelegramNumberRecord): TelegramNumberSecrets {
    return record.secrets
      ? openTelegramNumberSecrets(record.secrets, this.options.secretsKey)
      : { session: null, cloudPassword: null };
  }

  private seal(secrets: TelegramNumberSecrets) {
    return sealTelegramNumberSecrets(secrets, this.options.secretsKey);
  }

  private inNumberQueue<Outcome>(accountName: TelegramNumberAccountName, work: () => Promise<Outcome>): Promise<Outcome> {
    const next = (this.numberQueues.get(accountName) ?? Promise.resolve()).then(work, work);
    this.numberQueues.set(accountName, next.then(() => undefined, () => undefined));
    return next;
  }
}

function teacherName(teacher: { firstName: string; lastName: string }): string {
  return `${teacher.firstName} ${teacher.lastName}`.trim();
}

function describe<Failure>(error: Failure): string {
  return error instanceof Error ? error.message : String(error);
}

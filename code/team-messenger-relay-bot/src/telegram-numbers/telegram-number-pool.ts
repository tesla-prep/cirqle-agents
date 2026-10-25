import { MtArgumentError, tl } from "@mtcute/core";

import type { ConnectedAccountRegistry } from "../connected-account-registry.js";
import { inboxIdOf, type InboxReaderRegistry } from "../inbox-readers.js";
import { accountOwnerId, parseAccountOwnerId, type MatrixUserId } from "../matrix-ids.js";
import { staffUserId } from "../team-staff-registry.js";
import type { BridgeProvisioningClient } from "../account-connection/bridge-provisioning-client.js";
import type { MatrixAppserviceClient } from "../matrix-client.js";
import type { TelegramLoginCodes } from "./telegram-login-codes.js";
import type { TelegramNumberDefaults, TelegramNumberDefaultsStore } from "./telegram-number-defaults.js";
import type { TelegramNumberEventPage, TelegramNumberEvents } from "./telegram-number-events.js";
import {
  profileDifferences,
  type CurrentTelegramProfile,
  type TelegramNumberProfile,
  type TelegramPhotoSource,
  type TelegramProfileField,
} from "./telegram-number-profile.js";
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
  poolErrorOf,
  TelegramNumberPoolError,
  TelegramNumberSettings,
  type TelegramPhotoChoice,
  type TelegramProfileTarget,
} from "./telegram-number-settings.js";
import { privacyChanges, type TelegramPrivacySettings } from "./telegram-privacy-settings.js";
import {
  CloudPasswordUnknownError,
  signInServiceSession,
  TelegramServiceConnection,
  TelegramSessionRevokedError,
  TelegramSessionTooFreshError,
  type TelegramApp,
} from "./telegram-service-session.js";
import { freeNumberDisplayName, teacherUsernameCandidates } from "./telegram-teacher-profile.js";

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
  /** The profile as Telegram has it; null until the service session read it. */
  profile: { firstName: string; lastName: string; bio: string } | null;
  /** What was changed in Telegram since Directory set the profile, and when the server saw it. */
  changedInTelegram: { fields: TelegramProfileField[]; since: string } | null;
}

/** Edit profile: what Directory keeps on the number, and what Telegram has now with its photo. */
export interface TelegramProfileView {
  set: { firstName: string; lastName: string; bio: string; username: string | null; photoSource: TelegramPhotoSource | null } | null;
  current: { firstName: string; lastName: string; bio: string; username: string | null; photoJpegBase64: string | null };
  changedInTelegram: TelegramProfileField[];
}

/** A number's Privacy: what Directory set (null before anyone did) and what Telegram has now. */
export interface TelegramPrivacyView {
  set: TelegramPrivacySettings | null;
  current: TelegramPrivacySettings;
  checkedAt: string | null;
}

/** Edit profile's Save: the profile and the photo to put. */
export interface TelegramProfileEdit {
  firstName: string;
  lastName: string;
  bio: string;
  username: string | null;
  photo: Exclude<TelegramPhotoChoice, { kind: "stored" }>;
}

/** What Apply to all puts on each number from the defaults. */
export interface TelegramDefaultsScope {
  privacy: boolean;
  freeProfiles: boolean;
  /** Replaces what teachers changed: name and bio from the template, Directory's photo back. */
  teacherProfiles: boolean;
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

const day = 24 * 3_600_000;
/** The cloud password stays off for at most this long after the teacher presses Start. */
const signInWindowMs = 3_600_000;
const signInPollMs = 10_000;
/** Privacy is read and put back this often; reading it is 13 calls per number. */
const privacyCheckMs = 6 * 3_600_000;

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
  private readonly settings: TelegramNumberSettings;

  constructor(
    private readonly options: {
      records: TelegramNumberRecords;
      defaults: TelegramNumberDefaultsStore;
      events: TelegramNumberEvents;
      /** Copies of the photos Directory sets, to put them back. */
      media: Pick<MatrixAppserviceClient, "uploadMedia" | "downloadMedia">;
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
  ) {
    this.settings = new TelegramNumberSettings({ records: options.records, events: options.events, media: options.media, logo: options.logo });
  }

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

  /**
   * Gives the teacher a free number under their name, the teacher's bio from the defaults and their Directory photo; the
   * number keeps its own privacy. They sign in through the returned link.
   */
  async issue(
    uid: string,
    teacher: { firstName: string; lastName: string; photo: Uint8Array | undefined },
    linkValidHours: number,
    actor: string,
  ): Promise<TeacherSignInLink> {
    const records = await this.options.records.list();
    if (records.some(record => record.teacher?.uid === uid)) throw new TelegramNumberPoolError("У сотрудника уже есть номер.");
    for (const candidate of records) {
      if (this.statusOf(candidate, await this.observation(candidate)) !== "free") continue;
      const link = await this.inNumberQueue(candidate.accountName, async () => {
        const record = await this.options.records.get(candidate.accountName);
        if (!record || this.statusOf(record, await this.observation(record)) !== "free") return undefined;
        const { teacherBio } = await this.options.defaults.get();
        await this.withService(record, connection =>
          this.settings.applyProfile(
            record,
            connection,
            {
              firstName: teacher.firstName,
              lastName: teacher.lastName,
              bio: teacherBio,
              username: null,
              usernameCandidates: teacherUsernameCandidates(teacher),
              photo: teacher.photo ? { kind: "jpeg", jpeg: teacher.photo, source: "directory" } : { kind: "logo" },
            },
            { actor, action: "profile", subject: uid },
          ),
        ).catch(error => {
          throw new TelegramNumberPoolError(`Telegram не принял профиль учителя на ${record.phone}: ${describe(poolErrorOf(error))}`);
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

  /**
   * Takes the number back: the free number's profile and privacy from the defaults return, the teacher's username goes,
   * and the teacher's devices are ended.
   */
  async takeBack(uid: string, actor: string): Promise<boolean> {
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
        const defaults = await this.options.defaults.get();
        const event = { actor, subject: uid };
        await this.settings.applyProfile(record, connection, this.freeProfileTarget(defaults), { ...event, action: "profile" });
        await this.settings.putPrivacy(record, connection, defaults.privacy, { ...event, action: "privacy" });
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

  /** Edit profile: what Directory keeps on the number and what Telegram has now, read from Telegram. */
  async profileOf(accountName: TelegramNumberAccountName): Promise<TelegramProfileView> {
    return this.inNumberQueue(accountName, async () => {
      const record = await this.serviceable(accountName);
      return this.withService(record, async connection => profileView(record.profile, await connection.profile(), await connection.photo())).catch(
        error => {
          throw poolErrorOf(error);
        },
      );
    });
  }

  /** Edit profile's Save: sets it at once, calling Telegram only for what differs, and replaces what the teacher changed. */
  async editProfile(accountName: TelegramNumberAccountName, edit: TelegramProfileEdit, actor: string): Promise<TelegramProfileView> {
    return this.changeProfile(accountName, actor, "profile", () => edit);
  }

  /** Puts back the profile Directory set, after a change made in Telegram. */
  async restoreProfile(accountName: TelegramNumberAccountName, actor: string): Promise<TelegramProfileView> {
    return this.changeProfile(accountName, actor, "profile-restored", record => {
      const kept = record.profile;
      if (!kept) throw new TelegramNumberPoolError("Directory hasn't set a profile on this number yet.");
      return { ...kept, photo: kept.photo ? { kind: "stored", photo: kept.photo } : { kind: "keep" } };
    });
  }

  /** The number's privacy: what Directory set and what Telegram has now, read from Telegram. */
  async privacyOf(accountName: TelegramNumberAccountName): Promise<TelegramPrivacyView> {
    return this.inNumberQueue(accountName, async () => {
      const record = await this.serviceable(accountName);
      const current = await this.withService(record, connection => connection.privacy()).catch(error => {
        throw poolErrorOf(error);
      });
      return { set: record.privacy ?? null, current, checkedAt: record.privacyCheckedAt ?? null };
    });
  }

  /** Sets this number's privacy at once; from then on the periodic check keeps it. */
  async setPrivacy(accountName: TelegramNumberAccountName, settings: TelegramPrivacySettings, actor: string): Promise<TelegramPrivacyView> {
    return this.inNumberQueue(accountName, async () => {
      const record = await this.serviceable(accountName);
      await this.withService(record, connection =>
        this.settings.putPrivacy(record, connection, settings, { actor, action: "privacy", subject: subjectOf(record) }),
      ).catch(error => {
        throw poolErrorOf(error);
      });
      return { set: settings, current: settings, checkedAt: new Date().toISOString() };
    });
  }

  defaults(): Promise<TelegramNumberDefaults> {
    return this.options.defaults.get();
  }

  /** New starting values; numbers keep theirs until Apply to all, issue or take-back. */
  async setDefaults(next: TelegramNumberDefaults, actor: string): Promise<TelegramNumberDefaults> {
    const before = await this.options.defaults.get();
    await this.options.defaults.set(next);
    const name = (profile: TelegramNumberDefaults["freeProfile"]) => `${profile.firstName} ${profile.lastName}`.trim();
    const line = (field: string, was: string, now: string) => (was === now ? [] : [{ field, before: was || null, after: now || null }]);
    await this.options.events.record({
      actor,
      action: "defaults",
      subject: "telegram-defaults",
      changes: [
        ...line("Free number name", name(before.freeProfile), name(next.freeProfile)),
        ...line("Free number bio", before.freeProfile.bio, next.freeProfile.bio),
        ...line("Teacher bio", before.teacherBio, next.teacherBio),
        ...privacyChanges(before.privacy, next.privacy),
      ],
    });
    return next;
  }

  /**
   * One number's part of Apply to all: the default privacy, the free profile on a free number, the template on a
   * teacher's (their name, the default bio, Directory's photo back); each only if `scope` says so.
   */
  async applyDefaults(accountName: TelegramNumberAccountName, scope: TelegramDefaultsScope, actor: string): Promise<void> {
    await this.inNumberQueue(accountName, async () => {
      const record = await this.serviceable(accountName);
      const defaults = await this.options.defaults.get();
      const event = { actor, subject: subjectOf(record) };
      const teacher = record.teacher;
      await this.withService(record, async connection => {
        if (scope.privacy) await this.settings.putPrivacy(record, connection, defaults.privacy, { ...event, action: "privacy" });
        if (!teacher && scope.freeProfiles) {
          await this.settings.applyProfile(record, connection, this.freeProfileTarget(defaults), { ...event, action: "profile" });
        }
        if (teacher && scope.teacherProfiles) {
          const kept = record.profile;
          await this.settings.applyProfile(
            record,
            connection,
            {
              firstName: teacher.firstName,
              lastName: teacher.lastName,
              bio: defaults.teacherBio,
              username: kept?.username ?? this.observations.get(accountName)?.profile?.username ?? null,
              photo: kept?.photo ? { kind: "stored", photo: kept.photo } : { kind: "keep" },
            },
            { ...event, action: "profile" },
          );
        }
      }).catch(error => {
        throw poolErrorOf(error);
      });
    });
    await this.refresh(accountName);
  }

  /** The event log from Directory's last read, for History. */
  events(log: string | undefined, afterId: number): Promise<TelegramNumberEventPage> {
    return this.options.events.after(log, afterId);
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
    if (observation.frozen) return;
    if (observation.profile) {
      await this.settings.trackProfile(record, observation.profile, () => this.withService(record, connection => connection.photo()), subjectOf(record));
    }
    if (!record.privacyCheckedAt || Date.now() - Date.parse(record.privacyCheckedAt) >= privacyCheckMs) await this.checkPrivacy(accountName);
  }

  /**
   * Reads the number's privacy and puts back what was changed in Telegram (the teacher can change it on their phone);
   * a number from before VLA-211 takes what Telegram has as its own. A failure tries again in an hour.
   */
  private async checkPrivacy(accountName: TelegramNumberAccountName): Promise<void> {
    const record = await this.options.records.get(accountName);
    if (!record) return;
    try {
      await this.withService(record, async connection => {
        if (!record.privacy) {
          const current = await connection.privacy();
          await this.options.records.update(accountName, stored => stored && { ...stored, privacy: current, privacyCheckedAt: new Date().toISOString() });
          return;
        }
        const restored = await this.settings.putPrivacy(record, connection, record.privacy, {
          actor: "system",
          action: "privacy-restored",
          subject: subjectOf(record),
        });
        if (restored.length) console.log(`${record.phone}: privacy put back (${restored.map(change => change.field).join(", ")})`);
      });
    } catch (error) {
      console.error(`${record.phone}: checking privacy failed`, describe(error));
      const retryAt = new Date(Date.now() - privacyCheckMs + 3_600_000).toISOString();
      await this.options.records.update(accountName, stored => stored && { ...stored, privacyCheckedAt: retryAt });
    }
  }

  /**
   * Signs the service session in with a code the bridge session receives, sets
   * a cloud password only the server knows, and puts the number's privacy on
   * (the defaults for a new number), and on a free number the free profile.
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
          const defaults = await this.options.defaults.get();
          const event = { actor: "system", subject: subjectOf(updated) };
          await this.settings.putPrivacy(updated, connection, updated.privacy ?? defaults.privacy, { ...event, action: "privacy" });
          if (!updated.teacher) await this.settings.applyProfile(updated, connection, this.freeProfileTarget(defaults), { ...event, action: "profile" });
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
      profile: previous?.profile ?? null,
    };
    if (record.serviceSessionSince) {
      try {
        await this.withService(record, async (connection, secrets) => {
          observation.devices = await connection.devices();
          observation.cloudPassword = await connection.cloudPasswordState(secrets.cloudPassword);
          observation.frozen = await connection.isFrozen();
          observation.profile = await connection.profile();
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
    const changed = record.profile && observation.profile ? profileDifferences(record.profile, observation.profile) : [];
    return {
      accountName: record.accountName,
      phone: record.phone,
      status,
      teacher: teacher
        ? { uid: teacher.uid, name: teacherName(teacher), linkExpiresAt: teacher.linkExpiresAt, signedInAt: teacher.signedInAt ?? null }
        : null,
      username: observation.profile?.username ?? null,
      devices: people.map(device => ({ name: device.name, since: device.createdAt.toISOString() })),
      endsDevicesAt:
        status === "taking-back" && record.serviceSessionSince
          ? new Date(Date.parse(record.serviceSessionSince) + day).toISOString()
          : null,
      problem: this.setupAttempts.get(record.accountName)?.error ?? this.bridgeAttempts.get(record.accountName)?.error ?? null,
      profile: observation.profile && { firstName: observation.profile.firstName, lastName: observation.profile.lastName, bio: observation.profile.bio },
      changedInTelegram: changed.length ? { fields: changed, since: record.profileChange?.at ?? new Date().toISOString() } : null,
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

  private async changeProfile(
    accountName: TelegramNumberAccountName,
    actor: string,
    action: "profile" | "profile-restored",
    targetOf: (record: TelegramNumberRecord) => TelegramProfileTarget,
  ): Promise<TelegramProfileView> {
    const view = await this.inNumberQueue(accountName, async () => {
      const record = await this.serviceable(accountName);
      const target = targetOf(record);
      return this.withService(record, async connection => {
        const profile = await this.settings.applyProfile(record, connection, target, { actor, action, subject: subjectOf(record) });
        return profileView(profile, await connection.profile(), await connection.photo());
      }).catch(error => {
        throw poolErrorOf(error);
      });
    });
    await this.refresh(accountName);
    return view;
  }

  /** The number, if its service session can act on it now. */
  private async serviceable(accountName: TelegramNumberAccountName): Promise<TelegramNumberRecord> {
    const record = await this.options.records.get(accountName);
    if (!record) throw new TelegramNumberPoolError("Number not found.");
    const observation = await this.observation(record);
    if (!record.serviceSessionSince || !observation.serviceSessionAlive) throw new TelegramNumberPoolError("The server isn't signed in to this number yet.");
    if (observation.frozen) throw new TelegramNumberPoolError("Telegram froze the account.");
    return record;
  }

  private freeProfileTarget(defaults: TelegramNumberDefaults): TelegramProfileTarget {
    return { ...defaults.freeProfile, username: null, photo: { kind: "logo" } };
  }

  private inNumberQueue<Outcome>(accountName: TelegramNumberAccountName, work: () => Promise<Outcome>): Promise<Outcome> {
    const next = (this.numberQueues.get(accountName) ?? Promise.resolve()).then(work, work);
    this.numberQueues.set(accountName, next.then(() => undefined, () => undefined));
    return next;
  }
}

/** History rows go to the teacher's card while the number is theirs, else to the number. */
function subjectOf(record: TelegramNumberRecord): string {
  return record.teacher?.uid ?? record.accountName;
}

function profileView(set: TelegramNumberProfile | undefined, current: CurrentTelegramProfile, photo: Uint8Array | null): TelegramProfileView {
  return {
    set: set ? { firstName: set.firstName, lastName: set.lastName, bio: set.bio, username: set.username, photoSource: set.photo?.source ?? null } : null,
    current: {
      firstName: current.firstName,
      lastName: current.lastName,
      bio: current.bio,
      username: current.username,
      photoJpegBase64: photo ? Buffer.from(photo).toString("base64") : null,
    },
    changedInTelegram: set ? profileDifferences(set, current) : [],
  };
}

function teacherName(teacher: { firstName: string; lastName: string }): string {
  return `${teacher.firstName} ${teacher.lastName}`.trim();
}

function describe<Failure>(error: Failure): string {
  return error instanceof Error ? error.message : String(error);
}

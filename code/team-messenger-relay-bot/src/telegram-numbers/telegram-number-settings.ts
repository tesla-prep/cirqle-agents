import { tl } from "@mtcute/core";

import type { MatrixAppserviceClient } from "../matrix-client.js";
import type { TelegramNumberEvents, TelegramNumberEventAction } from "./telegram-number-events.js";
import {
  currentProfileForHistory,
  profileChanges,
  profileDifferences,
  setProfileForHistory,
  type CurrentTelegramProfile,
  type TelegramNumberPhoto,
  type TelegramNumberProfile,
} from "./telegram-number-profile.js";
import type { TelegramNumberRecord, TelegramNumberRecords } from "./telegram-number-records.js";
import { privacyChanges, privacyDifferences, type TelegramChange, type TelegramPrivacySettings } from "./telegram-privacy-settings.js";
import { TelegramFloodWaitError, type TelegramServiceConnection } from "./telegram-service-session.js";

/** The photo to put on the account: the one it has, the school logo, a JPEG from Directory, or the one Directory set before. */
export type TelegramPhotoChoice =
  | { kind: "keep" }
  | { kind: "logo" }
  | { kind: "jpeg"; jpeg: Uint8Array; source: "directory" | "upload" }
  | { kind: "stored"; photo: TelegramNumberPhoto };

/** A profile to set. With `usernameCandidates` the first free one is taken, else `username` exactly (null removes it). */
export interface TelegramProfileTarget {
  firstName: string;
  lastName: string;
  bio: string;
  username: string | null;
  usernameCandidates?: string[];
  photo: TelegramPhotoChoice;
}

/** An error the administrator reads in Directory as it is; `retryAt` when Telegram asks to wait. */
export class TelegramNumberPoolError extends Error {
  constructor(
    message: string,
    readonly retryAt?: Date,
  ) {
    super(message);
  }
}

const telegramRefusals: Record<string, string> = {
  USERNAME_OCCUPIED: "This username is taken.",
  USERNAME_INVALID: "Telegram doesn't allow this username.",
  USERNAME_PURCHASE_AVAILABLE: "This username is for sale on Fragment.",
  ABOUT_TOO_LONG: "The bio is longer than Telegram allows.",
  FIRSTNAME_INVALID: "Telegram doesn't accept this first name.",
  LASTNAME_INVALID: "Telegram doesn't accept this last name.",
  PHOTO_INVALID_DIMENSIONS: "Telegram doesn't accept this photo. Choose another one.",
  PREMIUM_ACCOUNT_REQUIRED: "This setting needs Telegram Premium.",
  FROZEN_METHOD_INVALID: "Telegram froze the account.",
};

/** Telegram's refusals and flood waits as the administrator reads them; anything else stays as it was. */
export function poolErrorOf<Failure>(error: Failure): Failure | TelegramNumberPoolError {
  if (error instanceof TelegramFloodWaitError) {
    const at = error.retryAt.toISOString().slice(11, 16);
    return new TelegramNumberPoolError(`Telegram asks to wait until ${at} UTC.`, error.retryAt);
  }
  if (error instanceof tl.RpcError && telegramRefusals[error.text]) return new TelegramNumberPoolError(telegramRefusals[error.text]!);
  return error;
}

/**
 * Puts a profile and privacy on one account and writes what changed to the event log, which Directory turns into
 * History rows. The pool calls it inside the number's queue with an open service session.
 */
export class TelegramNumberSettings {
  constructor(
    private readonly deps: {
      records: TelegramNumberRecords;
      events: TelegramNumberEvents;
      media: Pick<MatrixAppserviceClient, "uploadMedia" | "downloadMedia">;
      logo: Uint8Array;
    },
  ) {}

  /** Sets the profile, calling Telegram only for what differs, and keeps it as the number's profile. */
  async applyProfile(
    record: TelegramNumberRecord,
    connection: TelegramServiceConnection,
    target: TelegramProfileTarget,
    event: { actor: string; action: TelegramNumberEventAction; subject: string },
  ): Promise<TelegramNumberProfile> {
    const current = await connection.profile();
    const kept = record.profile;
    const before = currentProfileForHistory(current, kept);
    if (target.firstName !== current.firstName || target.lastName !== current.lastName || target.bio !== current.bio) {
      await connection.setProfile({ firstName: target.firstName, lastName: target.lastName, bio: target.bio });
    }
    let username = target.username;
    if (target.usernameCandidates) username = await connection.setUsername(target.usernameCandidates);
    else if ((username ?? "").toLowerCase() !== (current.username ?? "").toLowerCase()) await connection.changeUsername(username);
    const profile: TelegramNumberProfile = {
      firstName: target.firstName,
      lastName: target.lastName,
      bio: target.bio,
      username,
      photo: await this.putPhoto(connection, target.photo, current.photoId, kept?.photo ?? null),
      setAt: new Date().toISOString(),
    };
    await this.deps.records.update(record.accountName, stored => stored && { ...stored, profile, profileChange: undefined });
    await this.deps.events.record({ ...event, changes: profileChanges(before, setProfileForHistory(profile)) });
    return profile;
  }

  /** Sets the settings that differ from Telegram's, keeps them as the number's privacy, and returns what changed. */
  async putPrivacy(
    record: TelegramNumberRecord,
    connection: TelegramServiceConnection,
    settings: TelegramPrivacySettings,
    event: { actor: string; action: TelegramNumberEventAction; subject: string },
  ): Promise<TelegramChange[]> {
    const current = await connection.privacy();
    const differing = privacyDifferences(settings, current);
    if (differing.length) await connection.setPrivacy(settings, differing);
    await connection.keepAccountLongest();
    await this.deps.records.update(record.accountName, stored => stored && { ...stored, privacy: settings, privacyCheckedAt: new Date().toISOString() });
    const changes = privacyChanges(current, settings);
    await this.deps.events.record({ ...event, changes });
    return changes;
  }

  /**
   * Compares Telegram's profile with the number's. A number from before VLA-211 takes Telegram's as its own. A change
   * made in Telegram is written to the log once and shown in Directory; it is never undone here.
   */
  async trackProfile(
    record: TelegramNumberRecord,
    current: CurrentTelegramProfile,
    photoOf: () => Promise<Uint8Array | null>,
    subject: string,
  ): Promise<void> {
    if (!record.profile) {
      const photo = current.photoId ? await this.keepCopy(current.photoId, photoOf) : null;
      const profile = { ...current, photo, setAt: new Date().toISOString() };
      await this.deps.records.update(record.accountName, stored => stored && { ...stored, profile });
      return;
    }
    const kept = record.profile;
    if (profileDifferences(kept, current).length === 0) {
      if (record.profileChange) await this.deps.records.update(record.accountName, stored => stored && { ...stored, profileChange: undefined });
      return;
    }
    const fingerprint = JSON.stringify(current);
    if (record.profileChange?.fingerprint === fingerprint) return;
    await this.deps.records.update(record.accountName, stored => stored && { ...stored, profileChange: { fingerprint, at: new Date().toISOString() } });
    await this.deps.events.record({
      actor: "system",
      action: "changed-in-telegram",
      subject,
      changes: profileChanges(setProfileForHistory(kept), currentProfileForHistory(current, kept)),
    });
  }

  private async putPhoto(
    connection: TelegramServiceConnection,
    choice: TelegramPhotoChoice,
    currentId: string | null,
    kept: TelegramNumberPhoto | null,
  ): Promise<TelegramNumberPhoto | null> {
    if (choice.kind === "keep") {
      if (!currentId) return null;
      return kept?.telegramId === currentId ? kept : await this.keepCopy(currentId, () => connection.photo());
    }
    if (choice.kind === "logo") {
      if (kept?.source === "logo" && kept.telegramId === currentId) return kept;
      return { telegramId: await connection.replacePhoto(this.deps.logo), source: "logo" };
    }
    if (choice.kind === "jpeg") {
      const mxc = await this.deps.media.uploadMedia(choice.jpeg, "image/jpeg", "telegram-photo.jpg");
      return { telegramId: await connection.replacePhoto(choice.jpeg), source: choice.source, mxc };
    }
    if (choice.photo.telegramId === currentId) return choice.photo;
    if (choice.photo.source !== "logo" && !choice.photo.mxc) {
      throw new TelegramNumberPoolError("Directory has no copy of this photo. Choose one in Edit profile.");
    }
    const jpeg = choice.photo.source === "logo" ? this.deps.logo : await this.deps.media.downloadMedia(choice.photo.mxc!);
    return { ...choice.photo, telegramId: await connection.replacePhoto(jpeg) };
  }

  /** The account's photo as the number's own, with a copy in Matrix media to put it back later. */
  private async keepCopy(telegramId: string, photoOf: () => Promise<Uint8Array | null>): Promise<TelegramNumberPhoto> {
    try {
      const jpeg = await photoOf();
      const mxc = jpeg ? await this.deps.media.uploadMedia(jpeg, "image/jpeg", "telegram-photo.jpg") : undefined;
      return { telegramId, source: "telegram", mxc };
    } catch (error) {
      console.error(`keeping a copy of Telegram photo ${telegramId} failed`, error instanceof Error ? error.message : error);
      return { telegramId, source: "telegram" };
    }
  }
}

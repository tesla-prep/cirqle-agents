import type { TelegramChange } from "./telegram-privacy-settings.js";

/** Where a photo came from; "telegram" is one the account already had, or one put on it in Telegram. */
export type TelegramPhotoSource = "logo" | "directory" | "upload" | "telegram";

/** The photo Directory set: its Telegram id, to notice a new one, and a copy in Matrix media, to put it back. */
export interface TelegramNumberPhoto {
  telegramId: string;
  source: TelegramPhotoSource;
  /** mxc:// copy of the JPEG; the logo needs none. */
  mxc?: string | undefined;
}

/**
 * The profile Directory keeps on a number: set in Edit profile, or by the template when the number is issued or taken
 * back. The teacher may change it in Telegram; the bot never undoes that, Directory shows it and offers Restore.
 */
export interface TelegramNumberProfile {
  firstName: string;
  lastName: string;
  bio: string;
  username: string | null;
  photo: TelegramNumberPhoto | null;
  setAt: string;
}

/** The profile as Telegram has it now. */
export interface CurrentTelegramProfile {
  firstName: string;
  lastName: string;
  bio: string;
  username: string | null;
  photoId: string | null;
}

export type TelegramProfileField = "Name" | "Bio" | "Username" | "Photo";

/** Telegram without Premium: 64 characters per name, 70 for the bio. */
export const nameMaxLength = 64;
export const bioMaxLength = 70;

/** Usernames: 5–32 characters, a–z, 0–9 and "_", starting with a letter and not ending with "_". */
export const usernamePattern = /^[a-z][a-z0-9_]{3,30}[a-z0-9]$/;

/** What was changed in Telegram since Directory set the profile. */
export function profileDifferences(set: TelegramNumberProfile, current: CurrentTelegramProfile): TelegramProfileField[] {
  const fields: TelegramProfileField[] = [];
  if (set.firstName.trim() !== current.firstName.trim() || set.lastName.trim() !== current.lastName.trim()) fields.push("Name");
  if (set.bio.trim() !== current.bio.trim()) fields.push("Bio");
  if ((set.username ?? "").toLowerCase() !== (current.username ?? "").toLowerCase()) fields.push("Username");
  if ((set.photo?.telegramId ?? null) !== current.photoId) fields.push("Photo");
  return fields;
}

/** A profile as History reads it. */
export interface ProfileForHistory {
  firstName: string;
  lastName: string;
  bio: string;
  username: string | null;
  photoId: string | null;
  photoSource: TelegramPhotoSource | null;
}

export function setProfileForHistory(profile: TelegramNumberProfile): ProfileForHistory {
  return { ...profile, photoId: profile.photo?.telegramId ?? null, photoSource: profile.photo?.source ?? null };
}

/** The current photo is Directory's when its id is the one Directory set; any other is "set in Telegram". */
export function currentProfileForHistory(current: CurrentTelegramProfile, set: TelegramNumberProfile | undefined): ProfileForHistory {
  const ours = set?.photo && set.photo.telegramId === current.photoId ? set.photo.source : "telegram";
  return { ...current, photoSource: current.photoId ? ours : null };
}

const photoLabels: Record<TelegramPhotoSource, string> = {
  logo: "School logo",
  directory: "Directory photo",
  upload: "Uploaded photo",
  telegram: "Photo set in Telegram",
};

/** History lines for going from `before` to `after`: name, bio, username and photo, each when it differs. */
export function profileChanges(before: ProfileForHistory, after: ProfileForHistory): TelegramChange[] {
  const changes: TelegramChange[] = [];
  const name = (profile: ProfileForHistory) => [profile.firstName, profile.lastName].map(part => part.trim()).filter(Boolean).join(" ") || null;
  const handle = (profile: ProfileForHistory) => (profile.username ? `@${profile.username}` : null);
  if (name(before) !== name(after)) changes.push({ field: "Name", before: name(before), after: name(after) });
  if (before.bio.trim() !== after.bio.trim()) changes.push({ field: "Bio", before: before.bio.trim() || null, after: after.bio.trim() || null });
  if (handle(before)?.toLowerCase() !== handle(after)?.toLowerCase()) changes.push({ field: "Username", before: handle(before), after: handle(after) });
  if (before.photoId !== after.photoId) {
    const was = before.photoSource && photoLabels[before.photoSource];
    const now = after.photoSource && photoLabels[after.photoSource];
    changes.push({ field: "Photo", before: was ?? null, after: now && now === was ? `New ${now.toLowerCase()}` : (now ?? null) });
  }
  return changes;
}

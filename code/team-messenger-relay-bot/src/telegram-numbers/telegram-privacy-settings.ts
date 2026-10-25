import type { tl } from "@mtcute/core";
import { z } from "zod";

/** Who may see or do something, as Telegram's Privacy and Security screen offers it. */
export type TelegramAudience = "everybody" | "contacts" | "nobody";

/** Who may start a chat with the account: anyone, only contacts and Premium users, or anyone who pays (read only, never set). */
export type NonContactMessages = "everybody" | "contacts-and-premium" | "paid";

/**
 * One account's privacy, as Directory sets it for that number. Voice messages and paid messages are left to Telegram:
 * restricting them needs Premium, and parents' voice messages are wanted.
 */
export interface TelegramPrivacySettings {
  phoneNumber: TelegramAudience;
  /** Telegram does not allow Nobody here. */
  findByPhone: "everybody" | "contacts";
  lastSeen: TelegramAudience;
  profilePhoto: TelegramAudience;
  bio: TelegramAudience;
  calls: TelegramAudience;
  callsPeerToPeer: TelegramAudience;
  groupInvites: TelegramAudience;
  forwards: TelegramAudience;
  birthday: TelegramAudience;
  giftsOnProfile: TelegramAudience;
  musicOnProfile: TelegramAudience;
  messagesFromNonContacts: NonContactMessages;
  archiveNewChats: boolean;
  hideReadTime: boolean;
}

type AudienceSetting = Exclude<keyof TelegramPrivacySettings, "messagesFromNonContacts" | "archiveNewChats" | "hideReadTime">;

/** The privacy key behind each audience setting, with its History label. */
export const audienceKeys: readonly { setting: AudienceSetting; key: tl.TypeInputPrivacyKey["_"]; label: string }[] = [
  { setting: "phoneNumber", key: "inputPrivacyKeyPhoneNumber", label: "Phone number" },
  { setting: "findByPhone", key: "inputPrivacyKeyAddedByPhone", label: "Find me by number" },
  { setting: "lastSeen", key: "inputPrivacyKeyStatusTimestamp", label: "Last seen and online" },
  { setting: "profilePhoto", key: "inputPrivacyKeyProfilePhoto", label: "Profile photo" },
  { setting: "bio", key: "inputPrivacyKeyAbout", label: "Bio" },
  { setting: "calls", key: "inputPrivacyKeyPhoneCall", label: "Calls" },
  { setting: "callsPeerToPeer", key: "inputPrivacyKeyPhoneP2P", label: "Peer-to-peer in calls" },
  { setting: "groupInvites", key: "inputPrivacyKeyChatInvite", label: "Groups and channels" },
  { setting: "forwards", key: "inputPrivacyKeyForwards", label: "Forwarded messages" },
  { setting: "birthday", key: "inputPrivacyKeyBirthday", label: "Birthday" },
  { setting: "giftsOnProfile", key: "inputPrivacyKeyStarGiftsAutoSave", label: "Gifts on profile" },
  { setting: "musicOnProfile", key: "inputPrivacyKeySavedMusic", label: "Music on profile" },
];

const globalLabels = {
  messagesFromNonContacts: "Messages from non-contacts",
  archiveNewChats: "Archive and mute new chats",
  hideReadTime: "Hide read time",
} as const;

/**
 * The school's starting privacy for a new or returned number (VLA-211): parents see the teacher's name, photo and bio,
 * never the number, last seen or a call button; anyone may write, and new chats are not archived.
 */
export const defaultPrivacy: TelegramPrivacySettings = {
  phoneNumber: "nobody",
  findByPhone: "contacts",
  lastSeen: "nobody",
  profilePhoto: "everybody",
  bio: "everybody",
  calls: "nobody",
  callsPeerToPeer: "nobody",
  groupInvites: "contacts",
  forwards: "contacts",
  birthday: "nobody",
  giftsOnProfile: "nobody",
  musicOnProfile: "nobody",
  messagesFromNonContacts: "everybody",
  archiveNewChats: false,
  hideReadTime: false,
};

const audience = z.enum(["everybody", "contacts", "nobody"]);

/** What Directory may set; "paid" is only ever read. */
export const privacySettingsSchema = z.object({
  phoneNumber: audience,
  findByPhone: z.enum(["everybody", "contacts"]),
  lastSeen: audience,
  profilePhoto: audience,
  bio: audience,
  calls: audience,
  callsPeerToPeer: audience,
  groupInvites: audience,
  forwards: audience,
  birthday: audience,
  giftsOnProfile: audience,
  musicOnProfile: audience,
  messagesFromNonContacts: z.enum(["everybody", "contacts-and-premium"]),
  archiveNewChats: z.boolean(),
  hideReadTime: z.boolean(),
});

/** Telegram's rules for an audience, without exceptions for single people. */
export function privacyRulesFor(value: TelegramAudience): tl.TypeInputPrivacyRule[] {
  if (value === "everybody") return [{ _: "inputPrivacyValueAllowAll" }];
  if (value === "contacts") return [{ _: "inputPrivacyValueAllowContacts" }, { _: "inputPrivacyValueDisallowAll" }];
  return [{ _: "inputPrivacyValueDisallowAll" }];
}

/** The audience a rule list reads as in the app; exceptions for single people are not an audience. */
export function audienceOf(rules: readonly tl.TypePrivacyRule[]): TelegramAudience {
  if (rules.some(rule => rule._ === "privacyValueAllowAll")) return "everybody";
  if (rules.some(rule => rule._ === "privacyValueAllowContacts")) return "contacts";
  return "nobody";
}

export function nonContactMessagesOf(settings: tl.TypeGlobalPrivacySettings): NonContactMessages {
  if (settings.newNoncontactPeersRequirePremium) return "contacts-and-premium";
  if (settings.noncontactPeersPaidStars && !settings.noncontactPeersPaidStars.isZero()) return "paid";
  return "everybody";
}

/** One line of History: what a field was and what it became; null for an empty value. */
export interface TelegramChange {
  field: string;
  before: string | null;
  after: string | null;
}

const audienceLabels: Record<TelegramAudience, string> = { everybody: "Everybody", contacts: "My contacts", nobody: "Nobody" };
const nonContactLabels: Record<NonContactMessages, string> = { everybody: "Everybody", "contacts-and-premium": "Contacts and Premium", paid: "Paid" };

function valueLabel(setting: keyof TelegramPrivacySettings, value: TelegramPrivacySettings[keyof TelegramPrivacySettings]): string {
  if (typeof value === "boolean") return value ? "On" : "Off";
  return setting === "messagesFromNonContacts" ? nonContactLabels[value as NonContactMessages] : audienceLabels[value as TelegramAudience];
}

function labelOf(setting: keyof TelegramPrivacySettings): string {
  return audienceKeys.find(entry => entry.setting === setting)?.label ?? globalLabels[setting as keyof typeof globalLabels];
}

/** The settings where `current` is not `desired`, in screen order. */
export function privacyDifferences(desired: TelegramPrivacySettings, current: TelegramPrivacySettings): (keyof TelegramPrivacySettings)[] {
  return (Object.keys(defaultPrivacy) as (keyof TelegramPrivacySettings)[]).filter(setting => desired[setting] !== current[setting]);
}

/** History lines for going from `before` to `after`, one per setting that differs. */
export function privacyChanges(before: TelegramPrivacySettings, after: TelegramPrivacySettings): TelegramChange[] {
  return privacyDifferences(after, before).map(setting => ({
    field: labelOf(setting),
    before: valueLabel(setting, before[setting]),
    after: valueLabel(setting, after[setting]),
  }));
}

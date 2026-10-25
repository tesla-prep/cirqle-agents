import { z } from "zod";

import type { JsonObject, MatrixAppserviceClient } from "../matrix-client.js";
import type { TelegramNumberProfile } from "./telegram-number-profile.js";
import type { SealedTelegramNumberSecrets } from "./telegram-number-secrets.js";
import { defaultPrivacy, privacySettingsSchema, type TelegramPrivacySettings } from "./telegram-privacy-settings.js";

/** `tg-<digits>`: the number's name in the account list, so its owner is `@account_telegram_tg-<digits>`. */
export type TelegramNumberAccountName = string & { readonly brand: "TelegramNumberAccountName" };

/** The teacher a number is issued to. */
interface TelegramNumberTeacher {
  /** Directory uid. */
  uid: string;
  firstName: string;
  lastName: string;
  /** When the number was issued; it also identifies the teacher's sign-in link. */
  issuedAt: string;
  linkExpiresAt: string;
  /** The teacher pressed «Start»: the cloud password is off until they sign in, at most an hour. */
  signInOpenedAt?: string | undefined;
  signedInAt?: string | undefined;
}

export interface TelegramNumberRecord {
  accountName: TelegramNumberAccountName;
  /** International format, e.g. +447877300139. */
  phone: string;
  secrets?: SealedTelegramNumberSecrets | undefined;
  /** When the current service session signed in: Telegram lets it end other sessions 24 hours later. */
  serviceSessionSince?: string | undefined;
  teacher?: TelegramNumberTeacher | undefined;
  /** Other devices signed in before this moment (the registration phone, a former teacher) are ended once Telegram allows. */
  endDevicesBefore?: string | undefined;
  /** The number was taken back, and its teacher's devices are not ended yet. */
  takenBackAt?: string | undefined;
  /** The profile Directory keeps on the number; a number from before VLA-211 keeps the one Telegram had. */
  profile?: TelegramNumberProfile | undefined;
  /** The Telegram profile last seen changed there (written to History once), and when. */
  profileChange?: { fingerprint: string; at: string } | undefined;
  /** The number's privacy as Directory set it; the periodic check puts it back every 6 hours. */
  privacy?: TelegramPrivacySettings | undefined;
  privacyCheckedAt?: string | undefined;
}

export function telegramNumberAccountName(phone: string): TelegramNumberAccountName {
  return `tg-${phone.replace(/\D/g, "")}` as TelegramNumberAccountName;
}

const recordsEventType = "com.cirqle.team_messenger.telegram_numbers";

const timestamp = z.string().optional();
const recordsSchema = z.object({
  numbers: z.array(
    z.object({
      accountName: z.string().regex(/^tg-\d{6,15}$/),
      phone: z.string().regex(/^\+\d{6,15}$/),
      secrets: z.string().optional(),
      serviceSessionSince: timestamp,
      teacher: z
        .object({
          uid: z.string(),
          firstName: z.string(),
          lastName: z.string(),
          issuedAt: z.string(),
          linkExpiresAt: z.string(),
          signInOpenedAt: timestamp,
          signedInAt: timestamp,
        })
        .optional(),
      endDevicesBefore: timestamp,
      takenBackAt: timestamp,
      profile: z
        .object({
          firstName: z.string(),
          lastName: z.string(),
          bio: z.string(),
          username: z.string().nullable(),
          photo: z
            .object({ telegramId: z.string(), source: z.enum(["logo", "directory", "upload", "telegram"]), mxc: z.string().optional() })
            .nullable(),
          setAt: z.string(),
        })
        .optional(),
      profileChange: z.object({ fingerprint: z.string(), at: z.string() }).optional(),
      // A privacy setting added later starts at the school's default.
      privacy: z
        .record(z.string(), z.unknown())
        .transform(stored => privacySettingsSchema.parse({ ...defaultPrivacy, ...stored }))
        .optional(),
      privacyCheckedAt: timestamp,
    }),
  ),
});

/**
 * The teacher number pool, kept as the relay bot's account data on the
 * homeserver like the account list. Every change goes through one queue: the
 * Directory API, teacher sign-ins and the periodic check all edit the same list.
 */
export class TelegramNumberRecords {
  private queue = Promise.resolve();

  constructor(private readonly client: MatrixAppserviceClient) {}

  async list(): Promise<TelegramNumberRecord[]> {
    const stored = await this.client.ownAccountData(recordsEventType);
    return stored === undefined ? [] : (recordsSchema.parse(stored).numbers as TelegramNumberRecord[]);
  }

  async get(accountName: TelegramNumberAccountName): Promise<TelegramNumberRecord | undefined> {
    return (await this.list()).find(record => record.accountName === accountName);
  }

  /** Replaces one record with what `change` returns; returning undefined removes it. */
  update(
    accountName: TelegramNumberAccountName,
    change: (record: TelegramNumberRecord | undefined) => TelegramNumberRecord | undefined,
  ): Promise<TelegramNumberRecord | undefined> {
    const work = async () => {
      const records = await this.list();
      const next = change(records.find(record => record.accountName === accountName));
      const others = records.filter(record => record.accountName !== accountName);
      const numbers = next ? [...others, next].sort((a, b) => a.phone.localeCompare(b.phone)) : others;
      // JSON round trip drops the undefined fields account data cannot hold.
      await this.client.setOwnAccountData(recordsEventType, JSON.parse(JSON.stringify({ numbers })) as JsonObject);
      return next;
    };
    const result = this.queue.then(work, work);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }
}

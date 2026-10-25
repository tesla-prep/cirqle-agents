import { z } from "zod";

import type { JsonObject, MatrixAppserviceClient } from "../matrix-client.js";
import { bioMaxLength, nameMaxLength } from "./telegram-number-profile.js";
import { defaultPrivacy, privacySettingsSchema, type TelegramPrivacySettings } from "./telegram-privacy-settings.js";

/**
 * What a number starts with, set in Directory: a free number's profile (with the school logo), the teacher's bio when
 * the number is issued (with the teacher's name and Directory photo), and the privacy a new or returned number gets.
 * Each number then keeps its own; `Apply to all` pushes these to every number.
 */
export interface TelegramNumberDefaults {
  freeProfile: { firstName: string; lastName: string; bio: string };
  teacherBio: string;
  privacy: TelegramPrivacySettings;
}

/** A free number shows the school, so a former teacher's parents never see a stranger's name. */
const builtInDefaults: TelegramNumberDefaults = {
  freeProfile: { firstName: "CIRQLE Academy", lastName: "", bio: "" },
  teacherBio: "Teacher at CIRQLE Academy",
  privacy: defaultPrivacy,
};

export const numberDefaultsSchema = z.object({
  freeProfile: z.object({
    firstName: z.string().trim().min(1).max(nameMaxLength),
    lastName: z.string().trim().max(nameMaxLength),
    bio: z.string().trim().max(bioMaxLength),
  }),
  teacherBio: z.string().trim().max(bioMaxLength),
  privacy: privacySettingsSchema,
});

const defaultsEventType = "com.cirqle.team_messenger.telegram_defaults";

/** Kept as the relay bot's account data; until Directory saves them, the built-in ones. */
export class TelegramNumberDefaultsStore {
  constructor(private readonly client: MatrixAppserviceClient) {}

  async get(): Promise<TelegramNumberDefaults> {
    const stored = (await this.client.ownAccountData(defaultsEventType)) as Partial<TelegramNumberDefaults> | undefined;
    // A privacy setting added after the defaults were saved starts at the built-in value.
    return numberDefaultsSchema.parse({ ...builtInDefaults, ...stored, privacy: { ...builtInDefaults.privacy, ...stored?.privacy } });
  }

  async set(defaults: TelegramNumberDefaults): Promise<void> {
    await this.client.setOwnAccountData(defaultsEventType, JSON.parse(JSON.stringify(defaults)) as JsonObject);
  }
}

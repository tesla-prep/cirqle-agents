import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

import { z } from "zod";

/** What lets the server act on a pool number without anyone at a phone. */
export interface TelegramNumberSecrets {
  /** mtcute string session of the service session; null until it signs in. */
  session: string | null;
  /** The account's cloud password, known only to the server; null until it is set. */
  cloudPassword: string | null;
}

/** AES-256-GCM ciphertext of TelegramNumberSecrets, as stored in the homeserver's account data. */
export type SealedTelegramNumberSecrets = string & { readonly brand: "SealedTelegramNumberSecrets" };

const secretsSchema = z.object({ session: z.string().nullable(), cloudPassword: z.string().nullable() });

/**
 * The account list lives on the homeserver, so a session that gives full access
 * to a Telegram account is stored there only encrypted, with the key from
 * TEAM_MESSENGER_TELEGRAM_SECRETS_KEY that only the relay bot holds.
 */
export function sealTelegramNumberSecrets(secrets: TelegramNumberSecrets, key: Buffer): SealedTelegramNumberSecrets {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(secrets), "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url") as SealedTelegramNumberSecrets;
}

export function openTelegramNumberSecrets(sealed: SealedTelegramNumberSecrets, key: Buffer): TelegramNumberSecrets {
  const raw = Buffer.from(sealed, "base64url");
  const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  const json = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
  return secretsSchema.parse(JSON.parse(json));
}

/** A cloud password nobody has to type: the server removes and restores it itself. */
export function newCloudPassword(): string {
  return randomBytes(24).toString("base64url");
}

import { Long, MemoryStorage, tl } from "@mtcute/core";
import { TelegramClient } from "@mtcute/node";

import { loginCodeIn } from "./telegram-login-codes.js";
import type { CurrentTelegramProfile } from "./telegram-number-profile.js";
import {
  audienceKeys,
  audienceOf,
  nonContactMessagesOf,
  privacyRulesFor,
  type TelegramPrivacySettings,
} from "./telegram-privacy-settings.js";

/** The bridge's Telegram app (my.telegram.org); the service session signs in with the same one. */
export interface TelegramApp {
  apiId: number;
  apiHash: string;
}

/** A device signed in to the account, as Telegram lists it, without our own service session. */
export interface TelegramDevice {
  hash: string;
  /** "Samsung Galaxy S23 · Telegram Android" */
  name: string;
  /** Signed in with our app: the bridge. Everything else is a phone or computer of a person. */
  ours: boolean;
  createdAt: Date;
}

/** Whether the cloud password is the one the server stored, missing, or someone else's. */
export type CloudPasswordState = "ours" | "none" | "foreign";

/** Telegram ended the service session: the teacher terminated it, or the account was deleted or banned. */
export class TelegramSessionRevokedError extends Error {}

/** A session younger than 24 hours may not end other sessions. */
export class TelegramSessionTooFreshError extends Error {}

/** The account has a cloud password the server does not know, so the service session cannot sign in. */
export class CloudPasswordUnknownError extends Error {}

/** Telegram asks to wait longer than mtcute waits by itself; the call may be made again after `retryAt`. */
export class TelegramFloodWaitError extends Error {
  readonly retryAt: Date;

  constructor(seconds: number) {
    super(`Telegram asks to wait ${seconds} seconds`);
    this.retryAt = new Date(Date.now() + seconds * 1000);
  }
}

/** The longest Telegram keeps an account nobody signs in to: a number may lie free for a long time. */
const accountTtlDays = 730;

/** Telegram's own account, which sends login codes. */
const telegramServiceUserId = 777000;

/** How the service session shows up in the account's device list. */
const serviceDeviceModel = "CIRQLE Directory";

function newClient(app: TelegramApp): TelegramClient {
  return new TelegramClient({
    apiId: app.apiId,
    apiHash: app.apiHash,
    storage: new MemoryStorage(),
    disableUpdates: true,
    logLevel: 1,
    initConnectionOptions: { deviceModel: serviceDeviceModel, appVersion: "1.0", systemVersion: "server" },
  });
}

/**
 * Signs a new service session in. Telegram sends the code to the account's
 * other sessions, so `readCode` finds it in the bridge's "Telegram" chat:
 *
 *   sendCode ──> Telegram ──> bridge session ──> chat 777000 in Matrix ──> readCode ──> signIn [──> cloud password]
 */
export async function signInServiceSession(
  app: TelegramApp,
  phone: string,
  readCode: (since: Date) => Promise<string | undefined>,
  cloudPassword: string | null,
): Promise<string> {
  const client = newClient(app);
  try {
    const since = new Date(Date.now() - 5_000);
    const sent = await client.sendCode({ phone });
    if (!("phoneCodeHash" in sent)) throw new Error("sendCode returned a user for a fresh session");
    let code: string | undefined;
    for (let attempt = 0; attempt < 40 && !code; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 3_000));
      code = await readCode(since);
    }
    if (!code) throw new Error("the login code did not reach the bridge's Telegram chat within 2 minutes");
    try {
      await client.signIn({ phone, phoneCodeHash: sent.phoneCodeHash, phoneCode: code });
    } catch (error) {
      if (!tl.RpcError.is(error, "SESSION_PASSWORD_NEEDED")) throw error;
      if (!cloudPassword) throw new CloudPasswordUnknownError("the account has a cloud password");
      await client.checkPassword(cloudPassword);
    }
    return await client.exportSession();
  } finally {
    await client.destroy();
  }
}

/** One connection to a pool account as its service session; close it when done. */
export class TelegramServiceConnection {
  private constructor(
    private readonly client: TelegramClient,
    private readonly app: TelegramApp,
  ) {}

  static async open(app: TelegramApp, session: string): Promise<TelegramServiceConnection> {
    const client = newClient(app);
    await client.importSession(session);
    return new TelegramServiceConnection(client, app);
  }

  async close(): Promise<void> {
    await this.client.destroy();
  }

  async devices(): Promise<TelegramDevice[]> {
    const { authorizations } = await this.call(() => this.client.call({ _: "account.getAuthorizations" }));
    return authorizations
      .filter(authorization => !authorization.current)
      .map(authorization => ({
        hash: authorization.hash.toString(),
        name: [authorization.deviceModel, authorization.appName].filter(Boolean).join(" · "),
        ours: authorization.apiId === this.app.apiId,
        createdAt: new Date(authorization.dateCreated * 1000),
      }));
  }

  /** Ends this session in Telegram: the number was deleted from Directory. */
  async signOut(): Promise<void> {
    await this.call(() => this.client.logOut());
  }

  async endDevice(device: TelegramDevice): Promise<void> {
    try {
      await this.call(() => this.client.call({ _: "account.resetAuthorization", hash: Long.fromString(device.hash) }));
    } catch (error) {
      if (tl.RpcError.is(error, "FRESH_RESET_AUTHORISATION_FORBIDDEN")) throw new TelegramSessionTooFreshError();
      throw error;
    }
  }

  /**
   * Answers Telegram's "is this you?" for a teacher's new sign-in, so it is not
   * left half-trusted. A service session younger than a day may not; Telegram
   * then confirms the device by itself after a while.
   */
  async confirmDevice(device: TelegramDevice): Promise<void> {
    try {
      await this.call(() =>
        this.client.call({ _: "account.changeAuthorizationSettings", hash: Long.fromString(device.hash), confirmed: true }),
      );
    } catch (error) {
      if (!tl.RpcError.is(error, "FRESH_RESET_AUTHORISATION_FORBIDDEN")) throw error;
    }
  }

  /**
   * Checks the stored password against the account. A check is built from the
   * account's latest getPassword answer; when another call asks for it in
   * between, Telegram rejects a correct password, so a rejection is only
   * believed when a fresh second check agrees.
   */
  async cloudPasswordState(stored: string | null): Promise<CloudPasswordState> {
    for (let attempt = 1; ; attempt++) {
      const password = await this.call(() => this.client.call({ _: "account.getPassword" }));
      if (!password.hasPassword) return "none";
      if (!stored) return "foreign";
      try {
        const check = await this.client.computeSrpParams(password, stored);
        await this.call(() => this.client.call({ _: "account.getPasswordSettings", password: check }));
        return "ours";
      } catch (error) {
        if (!tl.RpcError.is(error, "PASSWORD_HASH_INVALID")) throw error;
        if (attempt === 2) return "foreign";
      }
    }
  }

  async enableCloudPassword(password: string): Promise<void> {
    // An empty hint, not a missing one: mtcute serializes `undefined` as a broken string.
    await this.call(() => this.client.enableCloudPassword({ password, hint: "" }));
  }

  async removeCloudPassword(password: string): Promise<void> {
    await this.call(() => this.client.removeCloudPassword(password));
  }

  /**
   * The newest login code Telegram sent the account after `since`. Codes come
   * as messages from Telegram's service user 777000, whose last message the
   * dialog list already carries, so no peer lookup is needed.
   */
  async latestLoginCode(since: Date): Promise<string | undefined> {
    const dialogs = await this.call(() =>
      this.client.call({
        _: "messages.getDialogs",
        offsetDate: 0,
        offsetId: 0,
        offsetPeer: { _: "inputPeerEmpty" },
        limit: 20,
        hash: Long.ZERO,
      }),
    );
    if (dialogs._ === "messages.dialogsNotModified") return undefined;
    for (const message of dialogs.messages) {
      if (message._ !== "message" || message.peerId._ !== "peerUser" || message.peerId.userId !== telegramServiceUserId) continue;
      if (message.date * 1000 < since.getTime()) continue;
      const code = loginCodeIn(message.message);
      if (code) return code;
    }
    return undefined;
  }

  /** Telegram's 2025 account freeze shows up as `freeze_since_date` in the app config. */
  async isFrozen(): Promise<boolean> {
    const appConfig = await this.call(() => this.client.call({ _: "help.getAppConfig", hash: 0 }));
    if (appConfig._ !== "help.appConfig" || appConfig.config._ !== "jsonObject") return false;
    return appConfig.config.value.some(entry => entry.key === "freeze_since_date");
  }

  async profile(): Promise<CurrentTelegramProfile> {
    const me = await this.call(() => this.client.getFullUser("me"));
    return {
      firstName: me.firstName,
      lastName: me.lastName ?? "",
      bio: me.bio,
      username: me.username,
      photoId: me.fullPhoto?.id.toString() ?? null,
    };
  }

  /** The current profile photo as a JPEG, or null without one. */
  async photo(): Promise<Uint8Array | null> {
    const me = await this.call(() => this.client.getFullUser("me"));
    return me.fullPhoto ? await this.call(() => this.client.downloadAsBuffer(me.fullPhoto!)) : null;
  }

  /** Sets exactly this username, or none; a taken or invalid one fails with Telegram's error. */
  async changeUsername(username: string | null): Promise<void> {
    await this.call(() => this.client.setMyUsername(username)).catch(error => {
      if (!tl.RpcError.is(error, "USERNAME_NOT_MODIFIED")) throw error;
    });
  }

  async setProfile(profile: { firstName: string; lastName: string; bio: string }): Promise<void> {
    await this.call(() => this.client.updateProfile(profile));
  }

  /**
   * Takes the first free username of the candidates. When none is free the
   * account is left without one, so a former teacher's username never stays on it.
   */
  async setUsername(candidates: string[]): Promise<string | null> {
    for (const username of candidates) {
      try {
        await this.call(() => this.client.setMyUsername(username));
        return username;
      } catch (error) {
        if (tl.RpcError.is(error, "USERNAME_NOT_MODIFIED")) return username;
        const taken = ["USERNAME_OCCUPIED", "USERNAME_INVALID", "USERNAME_PURCHASE_AVAILABLE"];
        if (!(error instanceof tl.RpcError && taken.includes(error.text))) throw error;
      }
    }
    await this.call(() => this.client.setMyUsername(null)).catch(error => {
      if (!tl.RpcError.is(error, "USERNAME_NOT_MODIFIED")) throw error;
    });
    return null;
  }

  /** Deletes every profile photo and sets this one; returns the new photo's id. */
  async replacePhoto(jpeg: Uint8Array): Promise<string> {
    const photos = await this.call(() => this.client.getProfilePhotos("me"));
    if (photos.length) await this.call(() => this.client.deleteProfilePhotos(photos.map(photo => photo.inputPhoto)));
    const file = await this.call(() => this.client.uploadFile({ file: jpeg, fileName: "photo.jpg", fileMime: "image/jpeg" }));
    const uploaded = await this.call(() => this.client.call({ _: "photos.uploadProfilePhoto", file: file.inputFile }));
    if (uploaded.photo._ !== "photo") throw new Error("Telegram did not keep the photo");
    return uploaded.photo.id.toString();
  }

  /** Every privacy setting Directory manages, as Telegram has it now. */
  async privacy(): Promise<TelegramPrivacySettings> {
    const audiences: Partial<TelegramPrivacySettings> = {};
    for (const { setting, key } of audienceKeys) {
      const { rules } = await this.call(() => this.client.call({ _: "account.getPrivacy", key: { _: key } as tl.TypeInputPrivacyKey }));
      const value = audienceOf(rules);
      // Nobody is not a choice for "find me by number": Telegram answers the closest one.
      Object.assign(audiences, { [setting]: setting === "findByPhone" && value === "nobody" ? "contacts" : value });
    }
    const global = await this.call(() => this.client.call({ _: "account.getGlobalPrivacySettings" }));
    return {
      ...(audiences as TelegramPrivacySettings),
      messagesFromNonContacts: nonContactMessagesOf(global),
      archiveNewChats: Boolean(global.archiveAndMuteNewNoncontactPeers),
      hideReadTime: Boolean(global.hideReadMarks),
    };
  }

  /** Sets the listed settings to their value in `settings`; the others are not touched. */
  async setPrivacy(settings: TelegramPrivacySettings, only: readonly (keyof TelegramPrivacySettings)[]): Promise<void> {
    for (const { setting, key } of audienceKeys) {
      if (!only.includes(setting)) continue;
      await this.call(() =>
        this.client.call({ _: "account.setPrivacy", key: { _: key } as tl.TypeInputPrivacyKey, rules: privacyRulesFor(settings[setting]) }),
      );
    }
    if (!only.some(setting => setting === "messagesFromNonContacts" || setting === "archiveNewChats" || setting === "hideReadTime")) return;
    const current = await this.call(() => this.client.call({ _: "account.getGlobalPrivacySettings" }));
    const next: tl.TypeGlobalPrivacySettings = {
      ...current,
      archiveAndMuteNewNoncontactPeers: settings.archiveNewChats,
      hideReadMarks: settings.hideReadTime,
      newNoncontactPeersRequirePremium: settings.messagesFromNonContacts === "contacts-and-premium",
    };
    // Paying to write is never set by the school; whoever turned it on, it goes off.
    delete next.noncontactPeersPaidStars;
    await this.call(() => this.client.call({ _: "account.setGlobalPrivacySettings", settings: next }));
  }

  /** Telegram deletes an account nobody used for its TTL; the pool keeps the longest it allows. */
  async keepAccountLongest(): Promise<void> {
    const { days } = await this.call(() => this.client.call({ _: "account.getAccountTTL" }));
    if (days >= accountTtlDays) return;
    await this.call(() => this.client.call({ _: "account.setAccountTTL", ttl: { _: "accountDaysTTL", days: accountTtlDays } })).catch(error => {
      if (!tl.RpcError.is(error, "TTL_DAYS_INVALID")) throw error;
      console.error(`Telegram refused an account TTL of ${accountTtlDays} days`);
    });
  }

  private async call<Response>(request: () => Promise<Response>): Promise<Response> {
    try {
      return await request();
    } catch (error) {
      if (error instanceof tl.RpcError && error.code === tl.RpcError.UNAUTHORIZED) {
        throw new TelegramSessionRevokedError(error.text);
      }
      if (tl.RpcError.is(error, "FLOOD_WAIT_%d")) throw new TelegramFloodWaitError(error.seconds);
      throw error;
    }
  }
}

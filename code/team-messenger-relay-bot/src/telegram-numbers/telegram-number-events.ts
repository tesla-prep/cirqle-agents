import { randomUUID } from "node:crypto";

import { z } from "zod";

import type { JsonObject, MatrixAppserviceClient } from "../matrix-client.js";
import type { TelegramChange } from "./telegram-privacy-settings.js";

/**
 * What happened to a number's Telegram profile or privacy, for Directory's History:
 *
 *   profile              Directory or a template (issue, take back) set the profile
 *   profile-restored     an administrator put Directory's profile back after a change in Telegram
 *   changed-in-telegram  someone changed the name, bio, username or photo in Telegram (actor "system")
 *   privacy              Directory or a template set the privacy
 *   privacy-restored     the 6-hourly check put the privacy back (actor "system")
 *   defaults             the starting profile and privacy changed (subject "telegram-defaults")
 */
export type TelegramNumberEventAction = "profile" | "profile-restored" | "changed-in-telegram" | "privacy" | "privacy-restored" | "defaults";

export interface TelegramNumberEvent {
  id: number;
  at: string;
  /** Directory uid of the administrator, or "system". */
  actor: string;
  action: TelegramNumberEventAction;
  /** The teacher's uid while the number is issued, else the number's account name; "telegram-defaults" for the defaults. */
  subject: string;
  changes: TelegramChange[];
}

/** Directory reads the log from its last id; a new `log` (the account data was lost) means start from the beginning. */
export interface TelegramNumberEventPage {
  log: string;
  events: TelegramNumberEvent[];
}

const eventsEventType = "com.cirqle.team_messenger.telegram_events";

/** Directory reads every few minutes, so the newest 100 are plenty. */
const kept = 100;

const change = z.object({ field: z.string(), before: z.string().nullable(), after: z.string().nullable() });
const logSchema = z.object({
  log: z.string(),
  next: z.number().int(),
  events: z.array(
    z.object({
      id: z.number().int(),
      at: z.string(),
      actor: z.string(),
      action: z.enum(["profile", "profile-restored", "changed-in-telegram", "privacy", "privacy-restored", "defaults"]),
      subject: z.string(),
      changes: z.array(change),
    }),
  ),
});

type StoredLog = z.infer<typeof logSchema>;

/** The number events, kept as the relay bot's account data; writes go one at a time. */
export class TelegramNumberEvents {
  private queue = Promise.resolve();

  constructor(private readonly client: MatrixAppserviceClient) {}

  /** Writes one event; an event without changes is not written. */
  record(event: Omit<TelegramNumberEvent, "id" | "at">): Promise<void> {
    if (event.changes.length === 0) return Promise.resolve();
    const work = async () => {
      const log = await this.read();
      const next: StoredLog = {
        log: log.log,
        next: log.next + 1,
        events: [...log.events, { ...event, id: log.next, at: new Date().toISOString() }].slice(-kept),
      };
      await this.client.setOwnAccountData(eventsEventType, JSON.parse(JSON.stringify(next)) as JsonObject);
    };
    const result = this.queue.then(work, work);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  /** The events after `afterId` in log `log`; all of them when the log is another one. */
  async after(log: string | undefined, afterId: number): Promise<TelegramNumberEventPage> {
    const stored = await this.read();
    const from = stored.log === log ? afterId : -1;
    return { log: stored.log, events: stored.events.filter(event => event.id > from) };
  }

  private async read(): Promise<StoredLog> {
    const stored = await this.client.ownAccountData(eventsEventType);
    return stored === undefined ? { log: randomUUID(), next: 1, events: [] } : logSchema.parse(stored);
  }
}

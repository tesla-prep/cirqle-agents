import { z } from "zod";

import type { AppserviceEvent } from "../appservice-transaction.js";

/** What a bridge said about one of our events, from its `com.beeper.message_send_status`. */
export interface BridgeAnswer {
  eventId: string;
  ok: boolean;
  /** Meant for people, when the bridge gives one. */
  message: string | undefined;
  /** The raw error, such as WhatsApp's "failed to change participant: code 403". */
  internalError: string | undefined;
}

const statusSchema = z.object({
  status: z.string(),
  message: z.string().optional(),
  internal_error: z.string().optional(),
  error: z.string().optional(),
  "m.relates_to": z.object({ event_id: z.string() }),
});

/** The bridge's final answer about an event; undefined for anything else, or while it is still pending. */
export function bridgeAnswer(event: AppserviceEvent): BridgeAnswer | undefined {
  if (event.type !== "com.beeper.message_send_status") return undefined;
  const status = statusSchema.safeParse(event.content).data;
  if (!status || status.status === "PENDING") return undefined;
  return {
    eventId: status["m.relates_to"].event_id,
    ok: status.status === "SUCCESS",
    message: status.message || undefined,
    internalError: status.internal_error || status.error || undefined,
  };
}

interface Waiter {
  matches: (event: AppserviceEvent) => boolean;
  resolve: (event: AppserviceEvent | undefined) => void;
}

/**
 * Lets a request wait for what the homeserver pushes to the relay bot next,
 * such as the bridge's answer to an event the bot sent. `matches` runs on
 * every event of a transaction in order, so it may remember an earlier event
 * (the invite) to recognise a later one (the bridge's answer to it).
 */
export class AppserviceEventWaiter {
  private readonly waiting = new Set<Waiter>();

  handle(event: AppserviceEvent): void {
    for (const waiter of [...this.waiting]) {
      if (!waiter.matches(event)) continue;
      this.waiting.delete(waiter);
      waiter.resolve(event);
    }
  }

  /** The first event `matches` accepts, or undefined after `timeoutMs`. */
  next(matches: (event: AppserviceEvent) => boolean, timeoutMs: number): Promise<AppserviceEvent | undefined> {
    return new Promise(resolve => {
      const waiter: Waiter = {
        matches,
        resolve: event => {
          clearTimeout(timer);
          resolve(event);
        },
      };
      const timer = setTimeout(() => {
        this.waiting.delete(waiter);
        resolve(undefined);
      }, timeoutMs).unref();
      this.waiting.add(waiter);
    });
  }
}

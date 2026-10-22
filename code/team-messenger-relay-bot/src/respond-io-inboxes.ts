import { z } from "zod";

import type { InboxId } from "./inbox-readers.js";
import type { MatrixAppserviceClient } from "./matrix-client.js";
import type { MatrixUserId } from "./matrix-ids.js";

const respondIoEventType = "com.cirqle.team_messenger.respond_io";
const respondIoSchema = z.object({ inboxes: z.array(z.string()) });

/**
 * The WhatsApp inboxes whose private chats go to Respond.io, switched per inbox
 * in Directory («Messenger inboxes»). Kept as the relay bot's account data like
 * the reader lists; an inbox is off until Directory turns it on.
 */
export class RespondIoInboxRegistry {
  private queue = Promise.resolve();

  constructor(private readonly client: MatrixAppserviceClient) {}

  async inboxes(): Promise<Set<InboxId>> {
    const stored = await this.client.ownAccountData(respondIoEventType);
    return new Set(stored === undefined ? [] : (respondIoSchema.parse(stored).inboxes as InboxId[]));
  }

  /** One change at a time, so two quick toggles never lose one. */
  set(inbox: InboxId, enabled: boolean): Promise<void> {
    const work = async () => {
      const inboxes = await this.inboxes();
      if (enabled) inboxes.add(inbox);
      else inboxes.delete(inbox);
      await this.client.setOwnAccountData(respondIoEventType, { inboxes: [...inboxes].sort() });
    };
    const result = this.queue.then(work, work);
    this.queue = result.catch(() => undefined);
    return result;
  }
}

/**
 * The Respond.io adapter's user (code/team-messenger-respond-io): joined to the
 * private chats of the switched-on inboxes, so managers read and answer them in
 * Respond.io. Never in groups, and never listed under «People» for anyone.
 */
export function respondIoReaderId(serverName: string): MatrixUserId {
  return `@respond-io:${serverName}` as MatrixUserId;
}

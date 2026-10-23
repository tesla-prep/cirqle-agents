import { z } from "zod";

import type { MatrixAppserviceClient } from "./matrix-client.js";
import type { BridgeName, MatrixUserId } from "./matrix-ids.js";
import type { TeamStaffRegistry } from "./team-staff-registry.js";

/** One WhatsApp number or one Telegram account, as Directory names it: `whatsapp/<name>`, `telegram/<name>`. */
export type InboxId = string & { readonly brand: "InboxId" };

export function inboxIdOf(bridge: BridgeName, accountName: string): InboxId {
  return `${bridge}/${accountName}` as InboxId;
}

/** The reader lists Directory has set; an inbox missing here is read by all staff. */
export type InboxReaderLists = Readonly<Record<InboxId, MatrixUserId[]>>;

export function readersOf(lists: InboxReaderLists, inbox: InboxId, staff: readonly MatrixUserId[]): MatrixUserId[] {
  return [...(lists[inbox] ?? staff)];
}

/** Adds or removes one reader of one inbox, keeping everyone else in place. */
export function withReader(
  lists: InboxReaderLists,
  inbox: InboxId,
  staff: readonly MatrixUserId[],
  userId: MatrixUserId,
  isReader: boolean,
): InboxReaderLists {
  const readers = readersOf(lists, inbox, staff);
  if (readers.includes(userId) === isReader) return { ...lists, [inbox]: readers };
  return { ...lists, [inbox]: isReader ? [...readers, userId] : readers.filter(entry => entry !== userId) };
}

/** Makes `userId` a reader of exactly `chosen` among `inboxes`, writing every one of their lists out. */
export function withReaderInboxes(
  lists: InboxReaderLists,
  inboxes: readonly InboxId[],
  staff: readonly MatrixUserId[],
  userId: MatrixUserId,
  chosen: ReadonlySet<InboxId>,
): InboxReaderLists {
  return inboxes.reduce((next, inbox) => withReader(next, inbox, staff, userId, chosen.has(inbox)), lists);
}

/** A deleted inbox's list goes; were it kept, a new inbox under the same name would inherit it. */
function withoutInbox(lists: InboxReaderLists, inbox: InboxId): InboxReaderLists {
  return Object.fromEntries(Object.entries(lists).filter(([id]) => id !== inbox)) as InboxReaderLists;
}

export function withInboxReaders(lists: InboxReaderLists, inbox: InboxId, readers: readonly MatrixUserId[]): InboxReaderLists {
  return { ...lists, [inbox]: [...new Set(readers)] };
}

const readersEventType = "com.cirqle.team_messenger.readers";
const readersSchema = z.object({ inboxes: z.record(z.string(), z.array(z.string())) });

/**
 * Who reads each inbox, kept as the relay bot's account data on the homeserver
 * like the staff list. Directory sets the lists; issuing a Telegram number adds
 * its teacher. Only readers who are also staff get the inbox's chats. Until
 * Directory sets an inbox, all staff read it, which is how every inbox started.
 */
export class InboxReaderRegistry {
  private queue = Promise.resolve();

  constructor(
    private readonly client: MatrixAppserviceClient,
    private readonly staff: TeamStaffRegistry,
  ) {}

  async readers(inboxes: readonly InboxId[]): Promise<Map<InboxId, MatrixUserId[]>> {
    const [lists, staff] = [await this.lists(), await this.staff.list()];
    return new Map(inboxes.map(inbox => [inbox, readersOf(lists, inbox, staff)]));
  }

  setReaders(inbox: InboxId, readers: readonly MatrixUserId[]): Promise<void> {
    return this.update(lists => withInboxReaders(lists, inbox, readers));
  }

  setInboxesOf(userId: MatrixUserId, inboxes: readonly InboxId[], chosen: ReadonlySet<InboxId>): Promise<void> {
    return this.update((lists, staff) => withReaderInboxes(lists, inboxes, staff, userId, chosen));
  }

  setReader(inbox: InboxId, userId: MatrixUserId, isReader: boolean): Promise<void> {
    return this.update((lists, staff) => withReader(lists, inbox, staff, userId, isReader));
  }

  removeInbox(inbox: InboxId): Promise<void> {
    return this.update(lists => withoutInbox(lists, inbox));
  }

  private async lists(): Promise<InboxReaderLists> {
    const stored = await this.client.ownAccountData(readersEventType);
    return stored === undefined ? {} : (readersSchema.parse(stored).inboxes as InboxReaderLists);
  }

  /** Directory's two routes and the number pool edit the same lists; one change at a time. */
  private update(change: (lists: InboxReaderLists, staff: MatrixUserId[]) => InboxReaderLists): Promise<void> {
    const work = async () => {
      const inboxes = change(await this.lists(), await this.staff.list());
      await this.client.setOwnAccountData(readersEventType, { inboxes: { ...inboxes } });
    };
    const result = this.queue.then(work, work);
    this.queue = result.catch(() => undefined);
    return result;
  }
}

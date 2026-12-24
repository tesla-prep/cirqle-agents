import { z } from "zod";

import type { EphemeralEvent } from "../appservice-transaction.js";
import type { MatrixAppserviceClient } from "../matrix-client.js";
import { parseAccountOwnerId } from "../matrix-ids.js";
import type { MatrixRoomId, MatrixUserId } from "../matrix-ids.js";
import { isServiceUser } from "../staff-membership.js";

/** What staff did in a bridged chat that the account owner repeats. */
export type StaffActivity = { kind: "read"; eventId: string } | { kind: "typing"; typing: boolean };

/** Element repeats «typing» about every 20 s while someone types; the owner's notice lasts a bit longer. */
const typingTimeoutMs = 30_000;
const typingRefreshMs = 20_000;

const readReceiptsSchema = z.object({
  "m.read": z.record(z.string(), z.object({ ts: z.number().optional(), thread_id: z.string().optional() }).loose()).optional(),
});
const typingSchema = z.object({ user_ids: z.array(z.string()) });

/**
 * A person on staff: someone on this server who is not a bridge user, a bot,
 * the account owner, or one of the service readers (Learning Center, Respond.io).
 */
function isStaff(userId: string, serverName: string, owner: MatrixUserId, serviceReaders: ReadonlySet<string>): boolean {
  return userId !== owner && userId.endsWith(`:${serverName}`) && !isServiceUser(userId as MatrixUserId) && !serviceReaders.has(userId);
}

/**
 * Reads a receipt or typing notice: the latest message someone on staff read
 * in the main timeline, or whether anyone on staff is typing. Undefined when
 * it says nothing about staff.
 */
export function staffActivity(
  event: EphemeralEvent,
  serverName: string,
  owner: MatrixUserId,
  serviceReaders: ReadonlySet<string> = new Set(),
): StaffActivity | undefined {
  if (event.type === "m.typing") {
    const users = typingSchema.safeParse(event.content).data?.user_ids ?? [];
    return { kind: "typing", typing: users.some(userId => isStaff(userId, serverName, owner, serviceReaders)) };
  }
  if (event.type !== "m.receipt") return undefined;
  let latest: { eventId: string; ts: number } | undefined;
  for (const [eventId, receipts] of Object.entries(event.content)) {
    const readers = readReceiptsSchema.safeParse(receipts).data?.["m.read"] ?? {};
    for (const [userId, receipt] of Object.entries(readers)) {
      if (!isStaff(userId, serverName, owner, serviceReaders)) continue;
      if (receipt.thread_id && receipt.thread_id !== "main") continue;
      const ts = receipt.ts ?? 0;
      if (!latest || ts >= latest.ts) latest = { eventId, ts };
    }
  }
  return latest ? { kind: "read", eventId: latest.eventId } : undefined;
}

/**
 * The bridges carry read receipts and typing only for logged-in users
 * (mautrix bridgev2 drops them for relayed staff), so a client never saw that
 * we read their message or were answering. The account owner, whose receipts
 * and typing the bridge does carry, repeats them, like reactions (reaction-mirror.ts):
 *
 *   staff reads a chat (public m.read) ──> owner's m.read on the same message ──> blue ticks;
 *                                          the chat turns read on the number's phone too
 *   staff types                        ──> owner types, renewed every 20 s    ──> «typing…»
 *   nobody on staff types any more     ──> owner stops typing
 *
 * tuwunel pushes receipts and typing to the relay bot because its registration
 * has `receive_ephemeral: true`. Private receipts (`m.read.private`) are never
 * pushed, so someone who turned read receipts off in Element is not repeated.
 */
export class ReadTypingMirror {
  private readonly queues = new Map<MatrixRoomId, Promise<void>>();
  private readonly lastRead = new Map<MatrixRoomId, string>();
  /** Rooms where the owner is shown typing, with when that was last renewed. */
  private readonly typingSince = new Map<MatrixRoomId, number>();

  constructor(
    private readonly client: MatrixAppserviceClient,
    private readonly serverName: string,
    /** The account owner of a bridged chat staff write in, or undefined for any other room. */
    private readonly portalOwner: (room: MatrixRoomId) => MatrixUserId | undefined,
    private readonly serviceReaders: ReadonlySet<string>,
    private readonly now: () => number = Date.now,
    private readonly mirrorWhatsAppTyping = false,
  ) {}

  handle(event: EphemeralEvent): void {
    const room = event.room_id as MatrixRoomId | undefined;
    const owner = room ? this.portalOwner(room) : undefined;
    const activity = owner ? staffActivity(event, this.serverName, owner, this.serviceReaders) : undefined;
    if (!room || !owner || !activity) return;
    if (!this.mirrorWhatsAppTyping && activity.kind === "typing" && parseAccountOwnerId(owner, this.serverName)?.bridge === "whatsapp") return;
    const work = () =>
      this.apply(room, owner, activity).catch(error =>
        console.error(`${room}: repeating ${activity.kind} as the account failed`, error instanceof Error ? error.message : error),
      );
    const next = (this.queues.get(room) ?? Promise.resolve()).then(work, work);
    this.queues.set(room, next);
    void next.then(() => {
      if (this.queues.get(room) === next) this.queues.delete(room);
    });
  }

  private async apply(room: MatrixRoomId, owner: MatrixUserId, activity: StaffActivity): Promise<void> {
    if (activity.kind === "read") {
      if (this.lastRead.get(room) === activity.eventId) return;
      await this.client.sendReadReceipt(room, activity.eventId, owner);
      this.lastRead.set(room, activity.eventId);
      return;
    }
    const since = this.typingSince.get(room);
    if (activity.typing) {
      if (since !== undefined && this.now() - since < typingRefreshMs) return;
      await this.client.setTyping(room, owner, true, typingTimeoutMs);
      this.typingSince.set(room, this.now());
    } else if (since !== undefined) {
      this.typingSince.delete(room);
      await this.client.setTyping(room, owner, false, typingTimeoutMs);
    }
  }
}

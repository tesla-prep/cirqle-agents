import { z } from "zod";

import type { AppserviceEvent } from "../appservice-transaction.js";
import type { MatrixAppserviceClient } from "../matrix-client.js";
import type { MatrixRoomId, MatrixUserId } from "../matrix-ids.js";
import { isServiceUser } from "../staff-membership.js";

/** Owner's room account data: which owner reaction stands for which staff reactions. */
const mirrorsType = "com.cirqle.team_messenger.reaction_mirrors";
const mirrorSchema = z.object({ staff: z.string(), mirror: z.string(), target: z.string(), key: z.string() });
const mirrorsSchema = z.object({ mirrors: z.array(mirrorSchema) });
export type ReactionMirrorEntry = z.infer<typeof mirrorSchema>;
/** Enough for the reactions anyone still takes back; older ones are forgotten. */
const keptMirrors = 300;

const annotationSchema = z.object({
  "m.relates_to": z.object({ rel_type: z.literal("m.annotation"), event_id: z.string(), key: z.string() }),
});

/**
 * A staff reaction to mirror, one taken back, or a mirror the bridge took
 * back itself: WhatsApp and Telegram keep one reaction per person, so when a
 * colleague's newer mirror replaced it, the bridge redacts the older one.
 */
export type ReactionChange =
  | { kind: "added"; staff: string; target: string; key: string }
  | { kind: "removed"; staff: string }
  | { kind: "replaced"; mirror: string };

const bridgeBot = /^@(whatsapp|telegram)bot:/;

/** Reads a staff member's reaction or redaction, or a bridge's redaction, out of an appservice event; undefined for anything else. */
export function reactionChange(event: AppserviceEvent, serverName: string, owner: MatrixUserId): ReactionChange | undefined {
  const sender = event.sender as MatrixUserId;
  const redacted = event.redacts ?? (typeof event.content.redacts === "string" ? event.content.redacts : undefined);
  if (event.type === "m.room.redaction" && redacted && bridgeBot.test(sender) && sender.endsWith(`:${serverName}`)) {
    return { kind: "replaced", mirror: redacted };
  }
  if (sender === owner || !sender.endsWith(`:${serverName}`) || isServiceUser(sender) || !event.event_id) return undefined;
  if (event.type === "m.reaction") {
    const relation = annotationSchema.safeParse(event.content).data?.["m.relates_to"];
    return relation ? { kind: "added", staff: event.event_id, target: relation.event_id, key: relation.key } : undefined;
  }
  return event.type === "m.room.redaction" && redacted ? { kind: "removed", staff: redacted } : undefined;
}

/**
 * What to do for one change, given the mirrors already in the room:
 * a reaction someone on staff already made with the same emoji shares that
 * mirror, and a mirror is taken back only with its last staff reaction.
 */
export function planMirror(
  mirrors: readonly ReactionMirrorEntry[],
  change: ReactionChange,
): { send?: { target: string; key: string }; redact?: string; reuse?: string } {
  if (change.kind === "replaced") return {};
  if (change.kind === "added") {
    const same = mirrors.find(entry => entry.target === change.target && entry.key === change.key);
    return same ? { reuse: same.mirror } : { send: { target: change.target, key: change.key } };
  }
  const entry = mirrors.find(mirror => mirror.staff === change.staff);
  if (!entry) return {};
  const shared = mirrors.some(mirror => mirror !== entry && mirror.mirror === entry.mirror);
  return shared ? {} : { redact: entry.mirror };
}

/**
 * The bridges drop reactions from relayed users (mautrix bridgev2:
 * ErrIgnoringReactionFromRelayedUser), so a staff reaction in a chat never
 * reached WhatsApp or Telegram. The account owner, whose reactions the bridge
 * does carry, repeats it:
 *
 *   staff 👍 on a message ──> owner 👍 on the same message ──> bridge ──> WhatsApp
 *   staff takes 👍 back   ──> owner's 👍 redacted          ──> bridge removes it
 *   colleague ❤️ after it  ──> owner ❤️, bridge redacts owner's 👍 ──> 👍 forgotten here,
 *                             so a later 👍 is sent again instead of "sharing" the dead one
 *
 * In Element both show, as "you and <account>". WhatsApp keeps one reaction
 * per person, so two different emoji from staff end as the later one.
 */
export class ReactionMirror {
  private readonly queues = new Map<MatrixRoomId, Promise<void>>();

  constructor(
    private readonly client: MatrixAppserviceClient,
    private readonly serverName: string,
    /** The account owner of a bridged chat staff write in, or undefined for any other room. */
    private readonly portalOwner: (room: MatrixRoomId) => MatrixUserId | undefined,
  ) {}

  handle(event: AppserviceEvent): void {
    const room = event.room_id as MatrixRoomId;
    const owner = this.portalOwner(room);
    const change = owner ? reactionChange(event, this.serverName, owner) : undefined;
    if (!owner || !change) return;
    const work = () =>
      this.apply(room, owner, change).catch(error =>
        console.error(`${room}: mirroring a reaction failed`, error instanceof Error ? error.message : error),
      );
    const next = (this.queues.get(room) ?? Promise.resolve()).then(work, work);
    this.queues.set(room, next);
  }

  private async apply(room: MatrixRoomId, owner: MatrixUserId, change: ReactionChange): Promise<void> {
    const stored = mirrorsSchema.safeParse(await this.client.roomAccountData(room, mirrorsType, owner));
    const mirrors = stored.data?.mirrors ?? [];
    if (change.kind === "replaced") {
      if (!mirrors.some(entry => entry.mirror === change.mirror)) return;
      await this.client.setRoomAccountData(room, mirrorsType, owner, {
        mirrors: mirrors.filter(entry => entry.mirror !== change.mirror),
      });
      return;
    }
    if (change.kind === "removed" && !mirrors.some(entry => entry.staff === change.staff)) return;
    const plan = planMirror(mirrors, change);
    let next: ReactionMirrorEntry[];
    if (change.kind === "added") {
      const mirror =
        plan.reuse ??
        (await this.client.sendEvent(
          room,
          "m.reaction",
          { "m.relates_to": { rel_type: "m.annotation", event_id: change.target, key: change.key } },
          owner,
        ));
      next = [...mirrors, { staff: change.staff, mirror, target: change.target, key: change.key }].slice(-keptMirrors);
      console.log(`${room}: reaction ${change.key} mirrored as ${owner}`);
    } else {
      if (plan.redact) await this.client.redact(room, plan.redact, owner);
      next = mirrors.filter(entry => entry.staff !== change.staff);
      if (plan.redact) console.log(`${room}: mirrored reaction taken back`);
    }
    await this.client.setRoomAccountData(room, mirrorsType, owner, { mirrors: next });
  }
}

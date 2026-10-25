import { z } from "zod";

import type { RoomStateEvent } from "./bridged-room-kind.js";

/**
 * Account space state CIRQLE Messenger reads: the numbers of the people a
 * WhatsApp number talks to whom WhatsApp names only by LID, so Contact info and
 * group member lists can show the number:
 *
 *   { "phones": { "195799069757505@lid": "+14695551234", ... } }
 *
 * Split over state keys "0", "1", … (contactPhonesPerEvent each), since an
 * event may be at most 64 KiB; a key no longer needed is left with no phones.
 */
export const contactPhonesEventType = "com.cirqle.team_messenger.contact_phones";

/** About 45 bytes each, so an event stays well under 64 KiB. */
const contactPhonesPerEvent = 1000;

const contactPhonesSchema = z.object({ phones: z.record(z.string(), z.string()) });

/**
 * The LIDs of the people in a bridged WhatsApp room: the contact of a private
 * chat WhatsApp names by LID (`<lid>@lid`), and the members of a group who are
 * LID ghosts (`@whatsapp_lid-<lid>`).
 */
export function contactLids(state: RoomStateEvent[], serverName: string): string[] {
  const lids = new Set<string>();
  const chatLid = state.find(event => event.type === "m.bridge")?.content.channel?.id?.match(/^(\d+)@lid$/)?.[1];
  if (chatLid) lids.add(chatLid);
  for (const event of state) {
    if (event.type !== "m.room.member" || event.content.membership !== "join" || !event.state_key?.endsWith(`:${serverName}`)) continue;
    const lid = event.state_key.match(/^@whatsapp_lid-(\d+):/)?.[1];
    if (lid) lids.add(lid);
  }
  return [...lids];
}

/**
 * The state events that make an account space list exactly `phones` (LID →
 * E.164) for `lids`: changed parts, and parts no longer needed emptied.
 * Nothing when the space already lists them.
 */
export function contactPhonesUpdates(
  space: RoomStateEvent[],
  lids: Iterable<string>,
  phones: ReadonlyMap<string, string>,
): { stateKey: string; content: { phones: Record<string, string> } }[] {
  const known = [...new Set(lids)].filter(lid => phones.has(lid)).sort();
  const wanted: Record<string, string>[] = [];
  for (let start = 0; start < known.length; start += contactPhonesPerEvent) {
    wanted.push(Object.fromEntries(known.slice(start, start + contactPhonesPerEvent).map(lid => [`${lid}@lid`, phones.get(lid)!])));
  }
  const current = new Map(
    space
      .filter(event => event.type === contactPhonesEventType && event.state_key !== undefined)
      .map(event => [event.state_key!, contactPhonesSchema.safeParse(event.content).data?.phones ?? {}]),
  );
  const keys = new Set([...wanted.map((_, index) => String(index)), ...current.keys()]);
  return [...keys]
    .map(stateKey => ({ stateKey, content: { phones: wanted[Number(stateKey)] ?? {} } }))
    .filter(update => {
      const listed = current.get(update.stateKey);
      return listed ? !samePhones(listed, update.content.phones) : Object.keys(update.content.phones).length > 0;
    });
}

function samePhones(listed: Record<string, string>, next: Record<string, string>): boolean {
  const entries = Object.entries(next);
  return Object.keys(listed).length === entries.length && entries.every(([lid, phone]) => listed[lid] === phone);
}

import { createHmac } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";

import type { BridgeLogin, ResolvedPerson } from "./account-connection/bridge-provisioning-client.js";
import type { MatrixAppserviceClient } from "./matrix-client.js";

const firstChats = "com.cirqle.team_messenger.whatsapp_first_chats";
const windowMs = 48 * 60 * 60_000;
const claimsSchema = z.record(z.string(), z.object({ inbox: z.string(), until: z.number() }));

export class WhatsAppChatRefusal extends Error {}

export function restricted(login: BridgeLogin, now = Date.now()): boolean {
  return (login.restrictedUntil?.getTime() ?? 0) > now;
}

// One relay instance owns this document. Persist the reservation before create_dm
// so concurrent Element and Respond.io requests and a restart see the same owner.
export class WhatsAppFirstChats {
  private queue = Promise.resolve();

  constructor(
    private readonly client: Pick<MatrixAppserviceClient, "ownAccountData" | "setOwnAccountData">,
    private readonly secret: string,
    private readonly database: string | null,
  ) {}

  async open(
    login: BridgeLogin,
    identifier: string,
    create: () => Promise<ResolvedPerson | undefined>,
  ): Promise<ResolvedPerson | undefined> {
    const next = this.queue.then(async () => {
      if (login.loggedOut || (login.state && login.state !== "CONNECTED")) {
        throw new WhatsAppChatRefusal("WhatsApp is not connected");
      }
      const { contact, existing } = this.contact(login.id, identifier);
      if (existing) return create();
      if (login.restrictedUntil && restricted(login)) {
        const until = login.restrictedUntil.toISOString().slice(0, 16).replace("T", " ");
        throw new WhatsAppChatRefusal(`WhatsApp has restricted new chats on this number until ${until} UTC`);
      }
      const key = createHmac("sha256", this.secret).update("wa-first-chat:" + contact).digest("hex");
      const stored = await this.client.ownAccountData(firstChats);
      const claims = stored === undefined ? {} : claimsSchema.parse(stored);
      const now = Date.now();
      for (const [hash, claim] of Object.entries(claims)) {
        if (claim.until <= now) delete claims[hash];
      }
      const prior = claims[key];
      if (prior && prior.inbox !== login.id) {
        throw new WhatsAppChatRefusal(`A chat with this contact was opened in the past 48 hours from WhatsApp …${prior.inbox.slice(-4)}. Use that inbox.`);
      }
      if (!prior) {
        claims[key] = { inbox: login.id, until: now + windowMs };
        await this.client.setOwnAccountData(firstChats, claims);
      }
      // A timeout may mean the bridge created the room. Keep the claim in that case.
      const person = await create();
      if (!prior && !person) {
        delete claims[key];
        await this.client.setOwnAccountData(firstChats, claims);
      }
      return person;
    });
    this.queue = next.then(() => undefined, () => undefined);
    return next;
  }

  private contact(loginId: string, identifier: string): { contact: string; existing: boolean } {
    let phone = /^\+?\d{7,15}$/.test(identifier) ? identifier.replace(/^\+/, "") : "";
    let lid = identifier.match(/^lid-(\d+)$/)?.[1] ?? "";
    if (!phone && !lid) throw new WhatsAppChatRefusal("Invalid WhatsApp contact");
    if (!this.database) return { contact: phone || identifier, existing: false };
    const db = new DatabaseSync(this.database, { readOnly: true });
    try {
      if (lid) phone = String(db.prepare("SELECT pn FROM whatsmeow_lid_map WHERE lid = ?").get(lid)?.pn ?? "");
      else lid = String(db.prepare("SELECT lid FROM whatsmeow_lid_map WHERE pn = ?").get(phone)?.lid ?? "");
      const existing = db.prepare(
        "SELECT 1 FROM message WHERE room_receiver = ? AND room_id IN (?, ?) LIMIT 1",
      ).get(loginId, phone + "@s.whatsapp.net", lid + "@lid");
      return { contact: phone || identifier, existing: !!existing };
    } finally {
      db.close();
    }
  }
}

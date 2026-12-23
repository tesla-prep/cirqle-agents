import { createHmac } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";

import type { BridgeLogin, ResolvedPerson } from "./account-connection/bridge-provisioning-client.js";
import { defaultWhatsAppSettings } from "./config.js";
import type { MatrixAppserviceClient } from "./matrix-client.js";

const firstChats = "com.cirqle.team_messenger.whatsapp_first_chats";
const claimsSchema = z.record(z.string(), z.object({ inbox: z.string(), until: z.number() }));

export class WhatsAppChatRefusal extends Error {}

export function restricted(login: BridgeLogin, now = Date.now()): boolean {
  return (login.restrictedUntil?.getTime() ?? 0) > now;
}

// One relay instance owns this document. Persist the reservation before create_dm
// so concurrent Element and Respond.io requests and a restart see the same owner.
export class WhatsAppFirstChats {
  private queue = Promise.resolve();
  private readonly opening = new Map<string, Promise<ResolvedPerson | undefined>>();

  // Serialize only the Matrix account-data updates. A slow create_dm can take
  // several minutes and must not stall unrelated inboxes.
  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work);
    this.queue = next.then(() => undefined, () => undefined);
    return next;
  }

  private async claims() {
    const stored = await this.client.ownAccountData(firstChats);
    return stored === undefined ? {} : claimsSchema.parse(stored);
  }

  constructor(
    private readonly client: Pick<MatrixAppserviceClient, "ownAccountData" | "setOwnAccountData">,
    private readonly secret: string,
    private readonly database: string | null,
    private readonly windowMs = defaultWhatsAppSettings.firstChatWindowMs,
  ) {}

  async open(
    login: BridgeLogin,
    identifier: string,
    create: () => Promise<ResolvedPerson | undefined>,
  ): Promise<ResolvedPerson | undefined> {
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
    const request = login.id + ":" + key;
    const pending = this.opening.get(request);
    if (pending) return pending;
    const next = this.reserveAndCreate(key, login.id, create);
    this.opening.set(request, next);
    try {
      return await next;
    } finally {
      this.opening.delete(request);
    }
  }

  private async reserveAndCreate(key: string, inbox: string, create: () => Promise<ResolvedPerson | undefined>) {
    const reservation = await this.serialize(async () => {
      const claims = await this.claims();
      const now = Date.now();
      for (const [hash, claim] of Object.entries(claims)) {
        if (claim.until <= now) delete claims[hash];
      }
      const prior = claims[key];
      if (prior && prior.inbox !== inbox) {
        throw new WhatsAppChatRefusal(`This contact is reserved for WhatsApp …${prior.inbox.slice(-4)} until ${new Date(prior.until).toISOString().slice(0, 16).replace("T", " ")} UTC. Use that inbox.`);
      }
      if (prior) return undefined;
      const until = now + this.windowMs;
      claims[key] = { inbox, until };
      await this.client.setOwnAccountData(firstChats, claims);
      return until;
    });
    // A timeout may mean the bridge created the room. Keep the claim in that case.
    const person = await create();
    if (reservation && !person) {
      await this.serialize(async () => {
        const claims = await this.claims();
        if (claims[key]?.inbox !== inbox || claims[key]?.until !== reservation) return;
        delete claims[key];
        await this.client.setOwnAccountData(firstChats, claims);
      });
    }
    return person;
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

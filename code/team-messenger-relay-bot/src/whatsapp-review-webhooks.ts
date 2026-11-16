import { z } from "zod";

import type { MatrixAppserviceClient } from "./matrix-client.js";
import type { MatrixUserId } from "./matrix-ids.js";

const webhooksEventType = "com.cirqle.team_messenger.whatsapp_review_webhooks";
const webhooksSchema = z.object({ owners: z.record(z.string(), z.string()) });

/**
 * The MacroDroid Webhook trigger on the phone of each WhatsApp number, which
 * presses Request review when WhatsApp bans it. The phone registers its own
 * address; it holds the device id, so it is never shown or logged. Kept in the
 * relay bot's account data, by account owner.
 */
export class WhatsAppReviewWebhooks {
  private owners: Map<string, string> | undefined;

  constructor(private readonly client: Pick<MatrixAppserviceClient, "ownAccountData" | "setOwnAccountData">) {}

  async set(owner: MatrixUserId, url: string): Promise<void> {
    const owners = await this.load();
    owners.set(owner, url);
    await this.save(owners);
  }

  async forget(owner: MatrixUserId): Promise<void> {
    const owners = await this.load();
    if (owners.delete(owner)) await this.save(owners);
  }

  /** Calls the number's webhook: true once MacroDroid took it, false with none registered or a failed call. */
  async press(owner: MatrixUserId): Promise<boolean> {
    const url = (await this.load()).get(owner);
    if (!url) return false;
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (response.ok) return true;
      console.error(`${owner}: review webhook answered ${response.status}`);
    } catch (error) {
      console.error(`${owner}: review webhook failed:`, error instanceof Error ? error.message : error);
    }
    return false;
  }

  private async load(): Promise<Map<string, string>> {
    if (!this.owners) {
      const stored = await this.client.ownAccountData(webhooksEventType);
      this.owners = new Map(Object.entries(stored === undefined ? {} : webhooksSchema.parse(stored).owners));
    }
    return this.owners;
  }

  private async save(owners: Map<string, string>): Promise<void> {
    await this.client.setOwnAccountData(webhooksEventType, { owners: Object.fromEntries(owners) });
  }
}

/**
 * A MacroDroid Webhook trigger address, https://trigger.macrodroid.com/<device id>/<identifier>,
 * as https; anything else is refused, so the server never calls an address a phone made up.
 */
export function reviewWebhookUrl(text: string): string | undefined {
  try {
    const url = new URL(text.trim());
    if (!["https:", "http:"].includes(url.protocol) || url.host !== "trigger.macrodroid.com" || url.username || url.password) return undefined;
    if (url.pathname.split("/").filter(Boolean).length !== 2) return undefined;
    url.protocol = "https:";
    return url.href;
  } catch {
    return undefined;
  }
}

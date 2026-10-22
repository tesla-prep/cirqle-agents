import type { RespondIoContact, RespondIoContactId, RespondIoEvent } from "./respond-io-messages.js";

/** One Respond.io Custom Channel: one of our WhatsApp numbers. */
export interface RespondIoChannel {
  /** Directory's inbox name, `whatsapp/<name>`. */
  inbox: string;
  channelId: string;
  /** The channel's API token: signs our webhook calls and Respond.io's calls to `/message`. */
  apiToken: string;
}

const retryDelaysMs = [1_000, 5_000, 15_000];

/**
 * Posts events to Respond.io's Custom Channel webhook. Respond.io answers 200
 * at once and processes later, so only network errors and non-200 answers are
 * retried, three times; then the event is logged and dropped.
 */
export async function postToRespondIo(
  webhookUrl: string,
  channel: RespondIoChannel,
  contactId: RespondIoContactId,
  events: RespondIoEvent[],
  contact?: RespondIoContact,
): Promise<void> {
  const body = JSON.stringify({ channelId: channel.channelId, contactId, events, ...(contact ? { contact } : {}) });
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(webhookUrl, {
        method: "POST",
        headers: { Authorization: `Bearer ${channel.apiToken}`, "Content-Type": "application/json" },
        body,
        signal: AbortSignal.timeout(15_000),
      });
      if (response.ok) return;
      throw new Error(`${response.status} ${(await response.text()).slice(0, 200)}`);
    } catch (error) {
      const delay = retryDelaysMs[attempt];
      const reason = error instanceof Error ? error.message : String(error);
      if (delay === undefined) throw new Error(`Respond.io refused ${events.map(event => event.type).join(",")}: ${reason}`, { cause: error });
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
}

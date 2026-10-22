import { z } from "zod";

import { respondIoUserId, type MatrixUserId } from "./matrix/matrix-ids.js";
import type { RespondIoChannel } from "./respond-io/respond-io-webhook.js";

export interface RespondIoAdapterConfiguration {
  homeserverUrl: string;
  serverName: string;
  adapterUserId: MatrixUserId;
  appserviceToken: string;
  homeserverToken: string;
  listen: { host: string; port: number };
  /** Where Respond.io reaches us: `<publicUrl>/message`, and signed file links under `<publicUrl>/files/`. */
  publicUrl: URL;
  fileLinkSecret: string;
  fileLinkTtlMs: number;
  webhookUrl: string;
  /** The one Custom Channel every number switched on in Directory goes to. */
  channel: RespondIoChannel;
  whatsappBridgeDatabase: string;
  /** The relay bot's route that opens a chat for a manager's first message; null when no token is set (first messages answer 404). */
  relayBot: { url: string; token: string } | null;
  /** For a pilot or a test: only chats with these numbers (digits) go to Respond.io and can be answered from it; null is everyone. */
  onlyContacts: ReadonlySet<string> | null;
}

const environmentSchema = z.object({
  TEAM_MESSENGER_HOMESERVER_URL: z.url().transform(url => url.replace(/\/$/, "")),
  TEAM_MESSENGER_SERVER_NAME: z.string().trim().min(1),
  RESPOND_IO_AS_TOKEN: z.string().min(32),
  RESPOND_IO_HS_TOKEN: z.string().min(32),
  RESPOND_IO_LISTEN_HOST: z.string().default("127.0.0.1"),
  RESPOND_IO_LISTEN_PORT: z.coerce.number().int().positive().default(9030),
  RESPOND_IO_PUBLIC_URL: z.url().transform(url => new URL(url.replace(/\/$/, ""))),
  RESPOND_IO_FILE_LINK_SECRET: z.string().min(32),
  RESPOND_IO_FILE_LINK_TTL_MINUTES: z.coerce.number().int().positive().default(60),
  RESPOND_IO_WEBHOOK_URL: z.url().default("https://webhook.respond.io/custom/channel/webhook/"),
  RESPOND_IO_CHANNEL_ID: z.string().min(1),
  RESPOND_IO_API_TOKEN: z.string().min(16),
  TEAM_MESSENGER_WHATSAPP_BRIDGE_DB: z.string().min(1),
  RESPOND_IO_ONLY_CONTACTS: z.string().default(""),
  RESPOND_IO_RELAY_BOT_URL: z.url().default("http://relay-bot:9020").transform(url => url.replace(/\/$/, "")),
  RESPOND_IO_RELAY_BOT_TOKEN: z.string().min(32).optional(),
});

export function loadRespondIoAdapterConfiguration(environment: NodeJS.ProcessEnv = process.env): RespondIoAdapterConfiguration {
  const env = environmentSchema.parse(environment);
  const serverName = env.TEAM_MESSENGER_SERVER_NAME;
  return {
    homeserverUrl: env.TEAM_MESSENGER_HOMESERVER_URL,
    serverName,
    adapterUserId: respondIoUserId(serverName),
    appserviceToken: env.RESPOND_IO_AS_TOKEN,
    homeserverToken: env.RESPOND_IO_HS_TOKEN,
    listen: { host: env.RESPOND_IO_LISTEN_HOST, port: env.RESPOND_IO_LISTEN_PORT },
    publicUrl: env.RESPOND_IO_PUBLIC_URL,
    fileLinkSecret: env.RESPOND_IO_FILE_LINK_SECRET,
    fileLinkTtlMs: env.RESPOND_IO_FILE_LINK_TTL_MINUTES * 60_000,
    webhookUrl: env.RESPOND_IO_WEBHOOK_URL,
    channel: { channelId: env.RESPOND_IO_CHANNEL_ID, apiToken: env.RESPOND_IO_API_TOKEN },
    whatsappBridgeDatabase: env.TEAM_MESSENGER_WHATSAPP_BRIDGE_DB,
    onlyContacts: contactDigits(env.RESPOND_IO_ONLY_CONTACTS),
    relayBot: env.RESPOND_IO_RELAY_BOT_TOKEN ? { url: env.RESPOND_IO_RELAY_BOT_URL, token: env.RESPOND_IO_RELAY_BOT_TOKEN } : null,
  };
}

/** `+1 302 618-0314, +79648986389` as digits; empty means every contact. */
export function contactDigits(list: string): ReadonlySet<string> | null {
  const numbers = list.split(",").map(phone => phone.replace(/\D/g, "")).filter(Boolean);
  return numbers.length ? new Set(numbers) : null;
}

export function contactAllowed(configuration: Pick<RespondIoAdapterConfiguration, "onlyContacts">, contactId: string): boolean {
  return !configuration.onlyContacts || configuration.onlyContacts.has(contactId.replace(/\D/g, ""));
}

import { z } from "zod";

import { respondIoUserId, whatsAppAccountOwnerId, type MatrixUserId } from "./matrix/matrix-ids.js";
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
  /** Each connected number's channel, by its owner `@account_whatsapp_<name>`. */
  channels: Map<MatrixUserId, RespondIoChannel>;
  whatsappBridgeDatabase: string;
}

const channelsSchema = z
  .array(
    z.object({
      inbox: z.string().regex(/^whatsapp\/[a-z0-9._-]{1,64}$/),
      channelId: z.string().min(1),
      apiToken: z.string().min(16),
    }),
  )
  .min(1);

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
  RESPOND_IO_CHANNELS: z.string().transform(text => channelsSchema.parse(JSON.parse(text))),
  TEAM_MESSENGER_WHATSAPP_BRIDGE_DB: z.string().min(1),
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
    channels: new Map(
      env.RESPOND_IO_CHANNELS.map(channel => [whatsAppAccountOwnerId(channel.inbox.slice("whatsapp/".length), serverName), channel]),
    ),
    whatsappBridgeDatabase: env.TEAM_MESSENGER_WHATSAPP_BRIDGE_DB,
  };
}

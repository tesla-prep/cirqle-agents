import { z } from "zod";

import { relayBotId, type BridgeName, type MatrixUserId } from "./matrix-ids.js";
import type { InboxId } from "./inbox-readers.js";
import type { TelegramApp } from "./telegram-numbers/telegram-service-session.js";

export interface RelayBotConfiguration {
  homeserverUrl: string;
  serverName: string;
  relayBotId: MatrixUserId;
  appserviceToken: string;
  homeserverToken: string;
  /** Tokens of Learning Center's appservice, which the relay bot registers (see learning-center-appservice.ts). */
  learningCenter: { appserviceToken: string; homeserverToken: string };
  /** Inboxes whose private chats also go to Respond.io: the adapter's user is joined to them (respond-io-reader.ts). */
  respondIoInboxes: Set<InboxId>;
  listen: { host: string; port: number };
  /** Staff until Directory first changes the list (see TeamStaffRegistry). */
  initialStaff: Set<MatrixUserId>;
  adminRoomAlias: string;
  reconcileIntervalMs: number;
  relinkCheckIntervalMs: number;
  bridgeProvisioning: Record<BridgeName, { url: string; secret: string }>;
  /** The teacher number pool: the bridge's Telegram app, the key sealing service sessions, the check interval. */
  telegramNumbers: { app: TelegramApp; secretsKey: Buffer; checkIntervalMs: number };
  connection: {
    secret: string;
    publicUrl: string;
    adminApiToken: string;
    listen: { host: string; port: number };
    /** The WhatsApp bridge database, mounted read-only, for `/api/whatsapp/lid-phones`. */
    whatsappBridgeDatabase: string | null;
    /** Bearer token Learning Center uses for `/api/whatsapp/lid-phones` only. */
    lidPhonesApiToken: string | null;
  };
}

const matrixUserId = z.string().regex(/^@[a-z0-9._=\-/]+:[A-Za-z0-9.-]+(:[0-9]+)?$/);
const inboxIdSchema = z.string().regex(/^(whatsapp|telegram)\/[a-z0-9._-]{1,64}$/);
const baseUrl = z.url().transform(url => url.replace(/\/$/, ""));

const environmentSchema = z.object({
  TEAM_MESSENGER_HOMESERVER_URL: baseUrl,
  TEAM_MESSENGER_SERVER_NAME: z.string().trim().min(1),
  TEAM_MESSENGER_AS_TOKEN: z.string().min(32),
  TEAM_MESSENGER_HS_TOKEN: z.string().min(32),
  TEAM_MESSENGER_LEARNING_CENTER_AS_TOKEN: z.string().min(32),
  TEAM_MESSENGER_LEARNING_CENTER_HS_TOKEN: z.string().min(32),
  TEAM_MESSENGER_LISTEN_HOST: z.string().default("127.0.0.1"),
  TEAM_MESSENGER_LISTEN_PORT: z.coerce.number().int().positive().default(9010),
  TEAM_MESSENGER_STAFF: z.string().default(""),
  TEAM_MESSENGER_RECONCILE_INTERVAL_MS: z.coerce.number().int().positive().default(600_000),
  TEAM_MESSENGER_RELINK_CHECK_INTERVAL_MS: z.coerce.number().int().positive().default(60_000),
  TEAM_MESSENGER_TELEGRAM_PROVISIONING_URL: baseUrl,
  TEAM_MESSENGER_TELEGRAM_PROVISIONING_SECRET: z.string().min(16),
  TEAM_MESSENGER_WHATSAPP_PROVISIONING_URL: baseUrl,
  TEAM_MESSENGER_WHATSAPP_PROVISIONING_SECRET: z.string().min(16),
  TEAM_MESSENGER_TELEGRAM_API_ID: z.coerce.number().int().positive(),
  TEAM_MESSENGER_TELEGRAM_API_HASH: z.string().regex(/^[0-9a-f]{32}$/),
  TEAM_MESSENGER_TELEGRAM_SECRETS_KEY: z.string().regex(/^[0-9a-f]{64}$/),
  TEAM_MESSENGER_TELEGRAM_CHECK_INTERVAL_MS: z.coerce.number().int().positive().default(300_000),
  TEAM_MESSENGER_CONNECTION_SECRET: z.string().min(32),
  TEAM_MESSENGER_CONNECTION_PUBLIC_URL: baseUrl,
  TEAM_MESSENGER_ADMIN_API_TOKEN: z.string().min(32),
  TEAM_MESSENGER_CONNECTION_LISTEN_HOST: z.string().default("127.0.0.1"),
  TEAM_MESSENGER_CONNECTION_LISTEN_PORT: z.coerce.number().int().positive().default(9020),
  TEAM_MESSENGER_WHATSAPP_BRIDGE_DB: z.string().min(1).optional(),
  TEAM_MESSENGER_LID_PHONES_TOKEN: z.string().min(32).optional(),
  TEAM_MESSENGER_RESPOND_IO_INBOXES: z.string().default(""),
});

export function loadRelayBotConfiguration(
  environment: NodeJS.ProcessEnv = process.env,
): RelayBotConfiguration {
  const env = environmentSchema.parse(environment);
  const serverName = env.TEAM_MESSENGER_SERVER_NAME;
  const staff = env.TEAM_MESSENGER_STAFF.split(",")
    .map(id => id.trim())
    .filter(Boolean)
    .map(id => matrixUserId.parse(id) as MatrixUserId);
  return {
    homeserverUrl: env.TEAM_MESSENGER_HOMESERVER_URL,
    serverName,
    relayBotId: relayBotId(serverName),
    appserviceToken: env.TEAM_MESSENGER_AS_TOKEN,
    homeserverToken: env.TEAM_MESSENGER_HS_TOKEN,
    learningCenter: {
      appserviceToken: env.TEAM_MESSENGER_LEARNING_CENTER_AS_TOKEN,
      homeserverToken: env.TEAM_MESSENGER_LEARNING_CENTER_HS_TOKEN,
    },
    respondIoInboxes: new Set(
      env.TEAM_MESSENGER_RESPOND_IO_INBOXES.split(",")
        .map(inbox => inbox.trim())
        .filter(Boolean)
        .map(inbox => inboxIdSchema.parse(inbox) as InboxId),
    ),
    listen: { host: env.TEAM_MESSENGER_LISTEN_HOST, port: env.TEAM_MESSENGER_LISTEN_PORT },
    initialStaff: new Set(staff),
    adminRoomAlias: `#admins:${serverName}`,
    reconcileIntervalMs: env.TEAM_MESSENGER_RECONCILE_INTERVAL_MS,
    relinkCheckIntervalMs: env.TEAM_MESSENGER_RELINK_CHECK_INTERVAL_MS,
    bridgeProvisioning: {
      telegram: {
        url: env.TEAM_MESSENGER_TELEGRAM_PROVISIONING_URL,
        secret: env.TEAM_MESSENGER_TELEGRAM_PROVISIONING_SECRET,
      },
      whatsapp: {
        url: env.TEAM_MESSENGER_WHATSAPP_PROVISIONING_URL,
        secret: env.TEAM_MESSENGER_WHATSAPP_PROVISIONING_SECRET,
      },
    },
    telegramNumbers: {
      app: { apiId: env.TEAM_MESSENGER_TELEGRAM_API_ID, apiHash: env.TEAM_MESSENGER_TELEGRAM_API_HASH },
      secretsKey: Buffer.from(env.TEAM_MESSENGER_TELEGRAM_SECRETS_KEY, "hex"),
      checkIntervalMs: env.TEAM_MESSENGER_TELEGRAM_CHECK_INTERVAL_MS,
    },
    connection: {
      secret: env.TEAM_MESSENGER_CONNECTION_SECRET,
      publicUrl: env.TEAM_MESSENGER_CONNECTION_PUBLIC_URL,
      adminApiToken: env.TEAM_MESSENGER_ADMIN_API_TOKEN,
      listen: {
        host: env.TEAM_MESSENGER_CONNECTION_LISTEN_HOST,
        port: env.TEAM_MESSENGER_CONNECTION_LISTEN_PORT,
      },
      whatsappBridgeDatabase: env.TEAM_MESSENGER_WHATSAPP_BRIDGE_DB ?? null,
      lidPhonesApiToken: env.TEAM_MESSENGER_LID_PHONES_TOKEN ?? null,
    },
  };
}

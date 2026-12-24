import { z } from "zod";

import { relayBotId, type BridgeName, type MatrixUserId } from "./matrix-ids.js";
import type { TelegramApp } from "./telegram-numbers/telegram-service-session.js";

export interface RelayBotConfiguration {
  homeserverUrl: string;
  serverName: string;
  relayBotId: MatrixUserId;
  appserviceToken: string;
  homeserverToken: string;
  /** Tokens of Learning Center's appservice, which the relay bot registers (see learning-center-appservice.ts). */
  learningCenter: { appserviceToken: string; homeserverToken: string };
  listen: { host: string; port: number };
  /** Staff until Directory first changes the list (see TeamStaffRegistry). */
  initialStaff: Set<MatrixUserId>;
  adminRoomAlias: string;
  reconcileIntervalMs: number;
  relinkCheckIntervalMs: number;
  whatsapp: WhatsAppSettings;
  /** Cirqle Team Bot and the monitoring chat it posts to; null when not configured. */
  alertTelegram: { botToken: string; chatId: string } | null;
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
    /** Bearer token the Respond.io adapter uses for `/api/respond-io/chats` only. */
    respondIoApiToken: string | null;
  };
}

const matrixUserId = z.string().regex(/^@[a-z0-9._=\-/]+:[A-Za-z0-9.-]+(:[0-9]+)?$/);
const baseUrl = z.url().transform(url => url.replace(/\/$/, ""));

const positiveInteger = z.string().trim().regex(/^[1-9]\d*$/).transform(Number).pipe(z.int().positive());
const minutes = positiveInteger.transform(value => value * 60_000).pipe(z.int().positive());

export const whatsappEnvironment = z.object({
  WHATSAPP_RELINK_MAX_ATTEMPTS: positiveInteger.default(3),
  WHATSAPP_RELINK_BACKOFF_MINUTES: z.string().transform(value => value.split(",")).pipe(z.array(minutes).min(1)).prefault("5,15,60"),
  WHATSAPP_RELINK_POLL_TTL_MINUTES: minutes.prefault("10"),
  WHATSAPP_RELINK_CODE_RESEND_MINUTES: minutes.prefault("3"),
  WHATSAPP_MANUAL_LOGIN_PAUSE_MINUTES: minutes.prefault("5"),
  WHATSAPP_FIRST_CHAT_WINDOW_HOURS: positiveInteger.transform(value => value * 3_600_000).pipe(z.int().positive()).prefault("48"),
  WHATSAPP_MIRROR_TYPING: z.enum(["true", "false"]).transform(value => value === "true").prefault("false"),
}).transform(env => ({
  maxAttempts: env.WHATSAPP_RELINK_MAX_ATTEMPTS,
  backoffMs: env.WHATSAPP_RELINK_BACKOFF_MINUTES,
  pollTtlMs: env.WHATSAPP_RELINK_POLL_TTL_MINUTES,
  codeResendMs: env.WHATSAPP_RELINK_CODE_RESEND_MINUTES,
  manualPauseMs: env.WHATSAPP_MANUAL_LOGIN_PAUSE_MINUTES,
  firstChatWindowMs: env.WHATSAPP_FIRST_CHAT_WINDOW_HOURS,
  mirrorTyping: env.WHATSAPP_MIRROR_TYPING,
}));

export type WhatsAppSettings = z.infer<typeof whatsappEnvironment>;
export const defaultWhatsAppSettings = whatsappEnvironment.parse({});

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
  TEAM_MESSENGER_ALERT_TELEGRAM_BOT_TOKEN: z.string().min(1).optional(),
  TEAM_MESSENGER_ALERT_TELEGRAM_CHAT_ID: z.string().min(1).optional(),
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
  TEAM_MESSENGER_RESPOND_IO_TOKEN: z.string().min(32).optional(),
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
    listen: { host: env.TEAM_MESSENGER_LISTEN_HOST, port: env.TEAM_MESSENGER_LISTEN_PORT },
    initialStaff: new Set(staff),
    adminRoomAlias: `#admins:${serverName}`,
    reconcileIntervalMs: env.TEAM_MESSENGER_RECONCILE_INTERVAL_MS,
    relinkCheckIntervalMs: env.TEAM_MESSENGER_RELINK_CHECK_INTERVAL_MS,
    whatsapp: whatsappEnvironment.parse(environment),
    alertTelegram:
      env.TEAM_MESSENGER_ALERT_TELEGRAM_BOT_TOKEN && env.TEAM_MESSENGER_ALERT_TELEGRAM_CHAT_ID
        ? { botToken: env.TEAM_MESSENGER_ALERT_TELEGRAM_BOT_TOKEN, chatId: env.TEAM_MESSENGER_ALERT_TELEGRAM_CHAT_ID }
        : null,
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
      respondIoApiToken: env.TEAM_MESSENGER_RESPOND_IO_TOKEN ?? null,
    },
  };
}

import { z } from "zod";

import {
  accountOwnerId,
  bridgeFor,
  type ConnectedAccount,
  type MatrixUserId,
} from "./matrix-ids.js";

export interface RelayBotConfiguration {
  homeserverUrl: string;
  serverName: string;
  appserviceToken: string;
  homeserverToken: string;
  listen: { host: string; port: number };
  accounts: ConnectedAccount[];
  staff: Set<MatrixUserId>;
  adminRoomAlias: string;
  reconcileIntervalMs: number;
}

const accountEntry = z
  .string()
  .regex(/^(whatsapp|telegram):[a-z0-9_]+$/, "expected <whatsapp|telegram>:<name>");
const matrixUserId = z.string().regex(/^@[a-z0-9._=\-/]+:[A-Za-z0-9.-]+(:[0-9]+)?$/);

const environmentSchema = z.object({
  TEAM_MESSENGER_HOMESERVER_URL: z.url(),
  TEAM_MESSENGER_SERVER_NAME: z.string().trim().min(1),
  TEAM_MESSENGER_AS_TOKEN: z.string().min(32),
  TEAM_MESSENGER_HS_TOKEN: z.string().min(32),
  TEAM_MESSENGER_LISTEN_HOST: z.string().default("127.0.0.1"),
  TEAM_MESSENGER_LISTEN_PORT: z.coerce.number().int().positive().default(9010),
  TEAM_MESSENGER_ACCOUNTS: z.string().trim().min(1),
  TEAM_MESSENGER_STAFF: z.string().default(""),
  TEAM_MESSENGER_RECONCILE_INTERVAL_MS: z.coerce.number().int().positive().default(600_000),
});

function list(value: string): string[] {
  return value.split(",").map(item => item.trim()).filter(Boolean);
}

export function loadRelayBotConfiguration(
  environment: NodeJS.ProcessEnv = process.env,
): RelayBotConfiguration {
  const env = environmentSchema.parse(environment);
  const serverName = env.TEAM_MESSENGER_SERVER_NAME;
  const accounts = list(env.TEAM_MESSENGER_ACCOUNTS).map(entry => {
    const [bridgeName, accountName] = accountEntry.parse(entry).split(":") as [
      "whatsapp" | "telegram",
      string,
    ];
    return {
      bridge: bridgeFor(bridgeName, serverName),
      ownerId: accountOwnerId(bridgeName, accountName, serverName),
    };
  });
  const staff = new Set(
    list(env.TEAM_MESSENGER_STAFF).map(id => matrixUserId.parse(id) as MatrixUserId),
  );
  return {
    homeserverUrl: env.TEAM_MESSENGER_HOMESERVER_URL.replace(/\/$/, ""),
    serverName,
    appserviceToken: env.TEAM_MESSENGER_AS_TOKEN,
    homeserverToken: env.TEAM_MESSENGER_HS_TOKEN,
    listen: { host: env.TEAM_MESSENGER_LISTEN_HOST, port: env.TEAM_MESSENGER_LISTEN_PORT },
    accounts,
    staff,
    adminRoomAlias: `#admins:${serverName}`,
    reconcileIntervalMs: env.TEAM_MESSENGER_RECONCILE_INTERVAL_MS,
  };
}

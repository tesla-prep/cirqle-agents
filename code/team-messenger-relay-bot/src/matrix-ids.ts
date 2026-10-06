export type MatrixUserId = string & { readonly brand: "MatrixUserId" };
export type MatrixRoomId = string & { readonly brand: "MatrixRoomId" };

export type BridgeName = "whatsapp" | "telegram";

export interface Bridge {
  name: BridgeName;
  botId: MatrixUserId;
  commandPrefix: string;
}

/** A WhatsApp number or a teacher's Telegram, owned by one Matrix user. */
export interface ConnectedAccount {
  bridge: Bridge;
  /** Directory uid for a teacher, or a short name for a shared number. */
  accountName: string;
  /** Who the account belongs to, as shown to staff (e.g. the teacher's full name). */
  displayName: string;
  ownerId: MatrixUserId;
}

/** Directory uids (`^[a-z][a-z0-9._-]{2,31}$`) and short names for shared numbers. */
export const accountNamePattern = /^[a-z0-9._-]{1,64}$/;

const bridgeCommandPrefixes: Record<BridgeName, string> = {
  whatsapp: "!wa",
  telegram: "!tg",
};

export function bridgeFor(name: BridgeName, serverName: string): Bridge {
  return {
    name,
    botId: `@${name}bot:${serverName}` as MatrixUserId,
    commandPrefix: bridgeCommandPrefixes[name],
  };
}

export function accountOwnerId(
  bridge: BridgeName,
  accountName: string,
  serverName: string,
): MatrixUserId {
  return `@account_${bridge}_${accountName}:${serverName}` as MatrixUserId;
}

/** Reads `@account_<bridge>_<name>:<server>` back into its bridge and account name. */
export function parseAccountOwnerId(
  userId: string,
  serverName: string,
): { bridge: BridgeName; accountName: string } | undefined {
  const match = userId.match(/^@account_(whatsapp|telegram)_([a-z0-9._-]{1,64}):(.+)$/);
  if (!match?.[1] || !match[2] || match[3] !== serverName) return undefined;
  return { bridge: match[1] as BridgeName, accountName: match[2] };
}

const bridgeLabels: Record<BridgeName, string> = { whatsapp: "WhatsApp", telegram: "Telegram" };

/** What staff see in Element's sidebar: the messenger and the name given in Directory. */
export function accountSpaceName(bridge: BridgeName, displayName: string): string {
  return `${bridgeLabels[bridge]} · ${displayName}`;
}

export function relayBotId(serverName: string): MatrixUserId {
  return `@relay-bot:${serverName}` as MatrixUserId;
}

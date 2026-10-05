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
  ownerId: MatrixUserId;
}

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

/** Same naming as deploy/team-messenger/local/configure.sh. */
export function accountOwnerId(
  bridge: BridgeName,
  accountName: string,
  serverName: string,
): MatrixUserId {
  return `@account_${bridge}_${accountName}:${serverName}` as MatrixUserId;
}

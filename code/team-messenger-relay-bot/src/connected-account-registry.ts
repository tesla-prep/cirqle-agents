import { z } from "zod";

import type { MatrixAppserviceClient } from "./matrix-client.js";
import {
  accountNamePattern,
  accountOwnerId,
  bridgeFor,
  type BridgeName,
  type ConnectedAccount,
} from "./matrix-ids.js";

/** One entry in the account list; stored without anything derivable from it. */
export interface RegisteredAccount {
  bridge: BridgeName;
  accountName: string;
  displayName: string;
}

const registryEventType = "com.cirqle.team_messenger.accounts";

const registrySchema = z.object({
  accounts: z.array(
    z.object({
      bridge: z.enum(["whatsapp", "telegram"]),
      accountName: z.string().regex(accountNamePattern),
      displayName: z.string(),
    }),
  ),
});

/**
 * The accounts the team works with, kept as the relay bot's account data on
 * the homeserver. An account is added when an admin creates its connection
 * link, so adding a teacher needs no config change or bridge restart.
 */
export class ConnectedAccountRegistry {
  constructor(
    private readonly client: MatrixAppserviceClient,
    private readonly serverName: string,
  ) {}

  async list(): Promise<ConnectedAccount[]> {
    return (await this.read()).map(account => ({
      ...account,
      bridge: bridgeFor(account.bridge, this.serverName),
      ownerId: accountOwnerId(account.bridge, account.accountName, this.serverName),
    }));
  }

  async register(account: RegisteredAccount): Promise<void> {
    await this.client.ensureUser(accountOwnerId(account.bridge, account.accountName, this.serverName));
    await this.client.setOwnAccountData(registryEventType, {
      accounts: withRegisteredAccount(await this.read(), account).map(entry => ({
        bridge: entry.bridge,
        accountName: entry.accountName,
        displayName: entry.displayName,
      })),
    });
  }

  private async read(): Promise<RegisteredAccount[]> {
    const stored = await this.client.ownAccountData(registryEventType);
    return stored === undefined ? [] : registrySchema.parse(stored).accounts;
  }
}

/** Adds the account, or updates its display name when it is already listed. */
export function withRegisteredAccount(
  accounts: RegisteredAccount[],
  account: RegisteredAccount,
): RegisteredAccount[] {
  const same = (entry: RegisteredAccount) =>
    entry.bridge === account.bridge && entry.accountName === account.accountName;
  return accounts.some(same)
    ? accounts.map(entry => (same(entry) ? account : entry))
    : [...accounts, account];
}

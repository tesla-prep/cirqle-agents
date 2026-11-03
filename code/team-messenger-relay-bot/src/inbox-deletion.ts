import { z } from "zod";

import type { BridgeProvisioningClient } from "./account-connection/bridge-provisioning-client.js";
import { receivesChat } from "./bridged-room-kind.js";
import type { ConnectedAccountRegistry } from "./connected-account-registry.js";
import { inboxIdOf, type InboxReaderRegistry } from "./inbox-readers.js";
import type { MatrixAppserviceClient } from "./matrix-client.js";
import { accountOwnerId, type BridgeName, type MatrixRoomId } from "./matrix-ids.js";
import type { RespondIoInboxRegistry } from "./respond-io-inboxes.js";
import { planStaffMembership } from "./staff-membership.js";
import type { TelegramNumberPool } from "./telegram-numbers/telegram-number-pool.js";
import type { TelegramNumberAccountName } from "./telegram-numbers/telegram-number-records.js";
import type { WhatsAppRelink } from "./whatsapp-relink.js";

export interface InboxDeletionDeps {
  client: MatrixAppserviceClient;
  serverName: string;
  adminRoom: MatrixRoomId;
  registry: ConnectedAccountRegistry;
  readers: InboxReaderRegistry;
  respondIo: RespondIoInboxRegistry;
  provisioning: Record<BridgeName, BridgeProvisioningClient>;
  relink: WhatsAppRelink;
  telegramNumbers: TelegramNumberPool;
  /** Called once the inbox is out of the lists, so its chats are cleaned up right away. */
  onDeleted: () => void;
}

/** Directory's answer: 200 deleted, 404 no such inbox, 409 with the reason it stays. */
export type InboxDeletionResult = { status: 200; body: { deleted: true } } | { status: 404 | 409; body: { error: string } };

interface DeletedAccount {
  bridge: BridgeName;
  accountName: string;
}

const deletedEventType = "com.cirqle.team_messenger.deleted_accounts";
const deletedSchema = z.object({
  accounts: z.array(z.object({ bridge: z.enum(["whatsapp", "telegram"]), accountName: z.string() })),
});

/**
 * Deletes an inbox Directory no longer needs (a dead or test number). Only an
 * inbox that is not connected can go, and a Telegram number only once it is
 * taken back from its teacher:
 *
 *   noted as deleted ──> relink cancelled, Telegram pool record and service session gone
 *     ──> out of the account list, the reader lists and Respond.io
 *     ──> every pass (now and after each reconcile): staff, Learning Center's reader and
 *         Respond.io's user leave its chats and space; the bridge login is logged out
 *     ──> a pass with nothing left to do drops the note
 *
 * The rooms stay with their history: the account owner and the bridge's
 * contacts remain in them, nothing is purged. A chat another of our inboxes is
 * in is left to that inbox's own pass, which keeps only its own readers there;
 * a private chat of the deleted number stays its own even when the bridge also
 * joined another inbox's owner to it (receivesChat).
 */
export class InboxDeletion {
  private queue = Promise.resolve();

  constructor(private readonly deps: InboxDeletionDeps) {}

  async delete(bridge: BridgeName, accountName: string): Promise<InboxDeletionResult> {
    const account = (await this.deps.registry.list()).find(
      entry => entry.bridge.name === bridge && entry.accountName === accountName,
    );
    if (!account) return { status: 404, body: { error: "not found" } };
    const logins = await this.deps.provisioning[bridge].logins(account.ownerId);
    if (logins.some(login => !login.loggedOut)) {
      return { status: 409, body: { error: "The number is connected. Disconnect it before deleting it." } };
    }
    if (bridge === "telegram" && (await this.deps.telegramNumbers.isIssued(accountName as TelegramNumberAccountName))) {
      return { status: 409, body: { error: "Take the number back from the teacher before deleting it." } };
    }
    const deleted = { bridge, accountName };
    await this.updateDeleted(accounts => [...accounts.filter(entry => !same(entry, deleted)), deleted]);
    await this.removeFromLists(deleted);
    console.log(`${account.ownerId}: deleted by Directory`);
    this.deps.onDeleted();
    return { status: 200, body: { deleted: true } };
  }

  /** One pass over every deleted inbox; it runs after each reconcile, so a restart halfway only delays it. */
  async cleanUp(): Promise<void> {
    for (const account of await this.deleted()) {
      await this.cleanUpAccount(account).catch(error =>
        console.error(
          `${account.bridge}/${account.accountName}: cleaning up the deleted inbox failed`,
          error instanceof Error ? error.message : error,
        ),
      );
    }
  }

  private async cleanUpAccount(account: DeletedAccount): Promise<void> {
    const registered = await this.deps.registry.list();
    if (registered.some(entry => entry.bridge.name === account.bridge && entry.accountName === account.accountName)) {
      await this.removeFromLists(account);
    }
    const owner = accountOwnerId(account.bridge, account.accountName, this.deps.serverName);
    const otherLogins = new Map(
      await Promise.all(
        registered
          .filter(entry => entry.bridge.name === account.bridge && entry.ownerId !== owner)
          .map(async entry => [entry.ownerId, await this.deps.provisioning[account.bridge].logins(entry.ownerId)] as const),
      ),
    );
    let removed = 0;
    for (const room of await this.deps.client.joinedRooms(owner)) {
      const members = await this.deps.client.members(room, owner);
      const state = await this.deps.client.roomState(room, owner);
      const anotherInboxChat = members.some(member => {
        const logins = otherLogins.get(member.userId);
        return member.membership === "join" && logins !== undefined && receivesChat(state, logins);
      });
      if (anotherInboxChat) continue;
      for (const userId of planStaffMembership(members, new Set(), this.deps.serverName).remove) {
        await this.deps.client.sendText(this.deps.adminRoom, `!admin users force-leave-room ${userId} ${room}`);
        removed++;
      }
    }
    const provisioning = this.deps.provisioning[account.bridge];
    const logins = await provisioning.logins(owner);
    if (logins.length) await provisioning.logoutAll(owner);
    if (removed || logins.length) {
      console.log(`${owner}: deleted inbox, ${removed} taken out of its chats, ${logins.length} bridge logins logged out`);
      return;
    }
    await this.updateDeleted(accounts => accounts.filter(entry => !same(entry, account)));
    console.log(`${owner}: deleted inbox cleaned up`);
  }

  private async removeFromLists(account: DeletedAccount): Promise<void> {
    const inbox = inboxIdOf(account.bridge, account.accountName);
    if (account.bridge === "whatsapp") await this.deps.relink.forget(accountOwnerId("whatsapp", account.accountName, this.deps.serverName));
    if (account.bridge === "telegram") await this.deps.telegramNumbers.remove(account.accountName as TelegramNumberAccountName);
    await this.deps.registry.remove(account.bridge, account.accountName);
    await this.deps.readers.removeInbox(inbox);
    await this.deps.respondIo.set(inbox, false);
  }

  private async deleted(): Promise<DeletedAccount[]> {
    const stored = await this.deps.client.ownAccountData(deletedEventType);
    return stored === undefined ? [] : deletedSchema.parse(stored).accounts;
  }

  private updateDeleted(change: (accounts: DeletedAccount[]) => DeletedAccount[]): Promise<void> {
    const work = async () => {
      const accounts = change(await this.deleted()).map(entry => ({ bridge: entry.bridge, accountName: entry.accountName }));
      await this.deps.client.setOwnAccountData(deletedEventType, { accounts });
    };
    const result = this.queue.then(work, work);
    this.queue = result.catch(() => undefined);
    return result;
  }
}

function same(a: DeletedAccount, b: DeletedAccount): boolean {
  return a.bridge === b.bridge && a.accountName === b.accountName;
}

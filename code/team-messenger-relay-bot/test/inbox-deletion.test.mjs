import assert from "node:assert/strict";
import test from "node:test";

import { ConnectedAccountRegistry } from "../dist/connected-account-registry.js";
import { InboxDeletion } from "../dist/inbox-deletion.js";
import { InboxReaderRegistry } from "../dist/inbox-readers.js";
import { RespondIoInboxRegistry } from "../dist/respond-io-inboxes.js";
import { TeamStaffRegistry } from "../dist/team-staff-registry.js";
import { TelegramNumberPool } from "../dist/telegram-numbers/telegram-number-pool.js";
import { TelegramNumberRecords } from "../dist/telegram-numbers/telegram-number-records.js";
import { WhatsAppRelink } from "../dist/whatsapp-relink.js";

const server = "messenger.test";
const user = localpart => `@${localpart}:${server}`;
const [anna, petr] = ["anna", "petr"].map(user);
const lcReader = user("learning-center");
const respondIoUser = user("respond-io");
const owner = (bridge, name) => user(`account_${bridge}_${name}`);
const deadOwner = owner("whatsapp", "wa-dead");
const mainOwner = owner("whatsapp", "main");
const freeTg = "tg-447700900123";
const issuedTg = "tg-447700900999";

/**
 *   whatsapp/main     connected
 *   whatsapp/wa-dead  logged out by WhatsApp, relinking: its space, a private chat, a group main is in too,
 *                     and a private chat of its own the bridge also joined main to
 *   telegram/<free>   in the pool, not connected
 *   telegram/<issued> in the pool, not connected, issued to a teacher
 */
function messenger() {
  const accountData = {
    "com.cirqle.team_messenger.accounts": {
      accounts: [
        { bridge: "whatsapp", accountName: "main", displayName: "Main" },
        { bridge: "whatsapp", accountName: "wa-dead", displayName: "qa test" },
        { bridge: "telegram", accountName: freeTg, displayName: "Free number" },
        { bridge: "telegram", accountName: issuedTg, displayName: "Maria Ivanova" },
      ],
    },
    "com.cirqle.team_messenger.staff": { staff: [anna, petr] },
    "com.cirqle.team_messenger.readers": { inboxes: { "whatsapp/wa-dead": [anna], "whatsapp/main": [anna, petr] } },
    "com.cirqle.team_messenger.respond_io": { inboxes: ["whatsapp/main", "whatsapp/wa-dead"] },
    "com.cirqle.team_messenger.telegram_numbers": {
      numbers: [
        { accountName: freeTg, phone: "+447700900123" },
        {
          accountName: issuedTg,
          phone: "+447700900999",
          teacher: { uid: "maria", firstName: "Maria", lastName: "Ivanova", issuedAt: "2026-10-20T10:00:00Z", linkExpiresAt: "2026-10-23T10:00:00Z" },
        },
      ],
    },
  };
  const rooms = new Map([
    ["!dead-space", new Map([[deadOwner, "join"], [anna, "join"], [petr, "join"], [lcReader, "join"]])],
    ["!dead-dm", new Map([[deadOwner, "join"], [user("whatsapp_15550001"), "join"], [anna, "join"], [respondIoUser, "join"]])],
    ["!shared-group", new Map([[deadOwner, "join"], [mainOwner, "join"], [anna, "join"], [user("whatsapp_15550002"), "join"]])],
    ["!main-chat", new Map([[mainOwner, "join"], [anna, "join"]])],
    [
      "!dead-dm-main-in",
      new Map([[deadOwner, "join"], [mainOwner, "join"], [user("whatsapp_15550003"), "join"], [anna, "join"], [petr, "join"]]),
    ],
  ]);
  const receivers = new Map([
    ["!dead-dm", "16463313251"],
    ["!dead-dm-main-in", "16463313251"],
  ]);
  const client = {
    ownAccountData: async type => accountData[type],
    setOwnAccountData: async (type, content) => void (accountData[type] = structuredClone(content)),
    joinedRooms: async userId => [...rooms].filter(([, members]) => members.get(userId) === "join").map(([room]) => room),
    members: async room => [...rooms.get(room)].map(([userId, membership]) => ({ userId, membership })),
    roomState: async room => [
      ...(receivers.has(room)
        ? [{ type: "m.bridge", state_key: "x", content: { "com.beeper.room_type": "dm", channel: { "fi.mau.receiver": receivers.get(room) } } }]
        : []),
      ...[...rooms.get(room)].map(([userId, membership]) => ({ type: "m.room.member", state_key: userId, content: { membership } })),
    ],
    sendText: async (_admin, text) => {
      const [, , command, userId, room] = text.split(" ");
      assert.equal(command, "force-leave-room");
      rooms.get(room).set(userId, "leave");
    },
  };

  let pendingCode;
  const logins = new Map([
    [mainOwner, [{ id: "15550000", name: "+1 555 0000", loggedOut: false }]],
    [deadOwner, [{ id: "16463313251", name: "+1 646 331 3251", loggedOut: true }]],
  ]);
  const calls = [];
  const bridge = {
    logins: async userId => logins.get(userId) ?? [],
    logoutAll: async userId => {
      calls.push(["logoutAll", userId]);
      logins.delete(userId);
    },
    startLogin: async () => ({ login_id: "relink", step_id: "phone", type: "user_input" }),
    continueLogin: async (_userId, step) =>
      step.step_id === "phone"
        ? { login_id: "relink", step_id: "code", type: "display_and_wait", display_and_wait: { type: "code", data: "ABCD-EFGH" } }
        : new Promise((_resolve, reject) => (pendingCode = reject)),
    cancelLogin: async (userId, step) => {
      calls.push(["cancelLogin", userId, step.step_id]);
      pendingCode?.(new Error("cancelled"));
    },
  };
  const provisioning = { whatsapp: bridge, telegram: bridge };

  const staff = new TeamStaffRegistry(client, new Set());
  const registry = new ConnectedAccountRegistry(client, server);
  const readers = new InboxReaderRegistry(client, staff);
  const relink = new WhatsAppRelink(registry, bridge, client, async () => true, { press: async () => false, forget: async () => {} });
  const telegramNumbers = new TelegramNumberPool({
    records: new TelegramNumberRecords(client),
    accounts: registry,
    readers,
    provisioning: bridge,
    serverName: server,
    onAccountsChanged: () => undefined,
  });
  let deletedCalls = 0;
  const deletion = new InboxDeletion({
    client,
    serverName: server,
    adminRoom: "!admins",
    registry,
    readers,
    respondIo: new RespondIoInboxRegistry(client),
    provisioning,
    relink,
    telegramNumbers,
    onDeleted: () => deletedCalls++,
  });
  const joined = room => [...rooms.get(room)].filter(([, membership]) => membership === "join").map(([userId]) => userId).sort();
  return { accountData, calls, deletion, relink, joined, deletedCalls: () => deletedCalls };
}

const accountNames = accountData => accountData["com.cirqle.team_messenger.accounts"].accounts.map(entry => `${entry.bridge}/${entry.accountName}`);

test("a connected inbox, a number still with its teacher and an unknown inbox are not deleted", async () => {
  const { accountData, deletion, deletedCalls } = messenger();
  const before = accountNames(accountData);
  assert.deepEqual(await deletion.delete("whatsapp", "main"), {
    status: 409,
    body: { error: "The number is connected. Disconnect it before deleting it." },
  });
  assert.deepEqual(await deletion.delete("telegram", issuedTg), {
    status: 409,
    body: { error: "Take the number back from the teacher before deleting it." },
  });
  assert.deepEqual(await deletion.delete("whatsapp", "nobody"), { status: 404, body: { error: "not found" } });
  assert.deepEqual(accountNames(accountData), before);
  assert.equal(accountData["com.cirqle.team_messenger.deleted_accounts"], undefined);
  assert.equal(deletedCalls(), 0);
});

test("a dead WhatsApp number leaves every list, stops relinking, and its readers leave its chats; the rooms stay", async () => {
  const { accountData, calls, deletion, relink, joined, deletedCalls } = messenger();
  await relink.check();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(relink.isRelinking(deadOwner), true);

  assert.deepEqual(await deletion.delete("whatsapp", "wa-dead"), { status: 200, body: { deleted: true } });
  assert.equal(deletedCalls(), 1);
  assert.deepEqual(accountNames(accountData), ["whatsapp/main", `telegram/${freeTg}`, `telegram/${issuedTg}`]);
  assert.deepEqual(accountData["com.cirqle.team_messenger.readers"].inboxes, { "whatsapp/main": [anna, petr] });
  assert.deepEqual(accountData["com.cirqle.team_messenger.respond_io"].inboxes, ["whatsapp/main"]);
  assert.deepEqual(accountData["com.cirqle.team_messenger.deleted_accounts"].accounts, [{ bridge: "whatsapp", accountName: "wa-dead" }]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [["cancelLogin", deadOwner, "code"]]);
  assert.equal(relink.isRelinking(deadOwner), false);
  await relink.check();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(relink.isRelinking(deadOwner), false);

  await deletion.cleanUp();
  assert.deepEqual(joined("!dead-space"), [deadOwner]);
  assert.deepEqual(joined("!dead-dm"), [deadOwner, user("whatsapp_15550001")].sort());
  // main's own pass decides who stays in a group both numbers are in.
  assert.deepEqual(joined("!shared-group"), [anna, deadOwner, mainOwner, user("whatsapp_15550002")].sort());
  assert.deepEqual(joined("!main-chat"), [anna, mainOwner].sort());
  assert.deepEqual(joined("!dead-dm-main-in"), [deadOwner, mainOwner, user("whatsapp_15550003")].sort());
  assert.deepEqual(calls.at(-1), ["logoutAll", deadOwner]);
  assert.equal(accountData["com.cirqle.team_messenger.deleted_accounts"].accounts.length, 1);

  await deletion.cleanUp();
  assert.deepEqual(accountData["com.cirqle.team_messenger.deleted_accounts"].accounts, []);
  assert.equal(calls.filter(([call]) => call === "logoutAll").length, 1);
});

test("a deleted Telegram number leaves the pool with its secrets; a number issued to a teacher stays", async () => {
  const { accountData, deletion } = messenger();
  assert.equal((await deletion.delete("telegram", freeTg)).status, 200);
  assert.deepEqual(
    accountData["com.cirqle.team_messenger.telegram_numbers"].numbers.map(record => record.accountName),
    [issuedTg],
  );
  assert.deepEqual(accountNames(accountData), ["whatsapp/main", "whatsapp/wa-dead", `telegram/${issuedTg}`]);
});

test("a deletion cut short before the inbox left the lists is finished by the next pass", async () => {
  const { accountData, deletion, joined } = messenger();
  accountData["com.cirqle.team_messenger.deleted_accounts"] = { accounts: [{ bridge: "whatsapp", accountName: "wa-dead" }] };
  await deletion.cleanUp();
  assert.equal(accountNames(accountData).includes("whatsapp/wa-dead"), false);
  assert.equal(accountData["com.cirqle.team_messenger.readers"].inboxes["whatsapp/wa-dead"], undefined);
  assert.deepEqual(joined("!dead-space"), [deadOwner]);
});

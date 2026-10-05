import assert from "node:assert/strict";
import test from "node:test";

import { accountOwnerInvites } from "../dist/appservice-transaction.js";
import { loadRelayBotConfiguration } from "../dist/config.js";
import { isServiceUser, planStaffMembership } from "../dist/staff-membership.js";

const server = "messenger.test";
const anna = `@anna:${server}`;
const petr = `@petr:${server}`;

test("invites and joins staff who are not in the room yet", () => {
  const plan = planStaffMembership(
    [
      { userId: `@account_telegram_maria:${server}`, membership: "join" },
      { userId: petr, membership: "invite" },
    ],
    new Set([anna, petr]),
    server,
  );
  assert.deepEqual(plan, { invite: [anna], forceJoin: [anna, petr], remove: [] });
});

test("leaves joined staff alone and keeps banned staff out", () => {
  const plan = planStaffMembership(
    [
      { userId: anna, membership: "join" },
      { userId: petr, membership: "ban" },
    ],
    new Set([anna, petr]),
    server,
  );
  assert.deepEqual(plan, { invite: [], forceJoin: [], remove: [] });
});

test("removes local people whose access was revoked, never service users", () => {
  const plan = planStaffMembership(
    [
      { userId: `@former:${server}`, membership: "join" },
      { userId: `@visitor:${server}`, membership: "invite" },
      { userId: `@gone:${server}`, membership: "leave" },
      { userId: `@whatsappbot:${server}`, membership: "join" },
      { userId: `@whatsapp_447700900123:${server}`, membership: "join" },
      { userId: `@telegram_123456:${server}`, membership: "join" },
      { userId: `@account_whatsapp_main:${server}`, membership: "join" },
      { userId: `@relay-bot:${server}`, membership: "join" },
      { userId: "@someone:other.server", membership: "join" },
    ],
    new Set(),
    server,
  );
  assert.deepEqual(plan.remove, [`@former:${server}`, `@visitor:${server}`]);
});

test("service users are recognised by localpart", () => {
  assert.equal(isServiceUser(`@telegrambot:${server}`), true);
  assert.equal(isServiceUser(`@account_telegram_maria:${server}`), true);
  assert.equal(isServiceUser(`@relay-bot:${server}`), true);
  assert.equal(isServiceUser(`@relay-bots-fan:${server}`), false);
  assert.equal(isServiceUser(anna), false);
});

test("picks only invites addressed to account owners", () => {
  const invites = accountOwnerInvites({
    events: [
      {
        type: "m.room.member",
        room_id: "!portal:x",
        sender: `@whatsappbot:${server}`,
        state_key: `@account_whatsapp_main:${server}`,
        content: { membership: "invite" },
      },
      {
        type: "m.room.member",
        room_id: "!portal:x",
        sender: `@whatsappbot:${server}`,
        state_key: anna,
        content: { membership: "invite" },
      },
      {
        type: "m.room.member",
        room_id: "!portal:x",
        sender: `@account_whatsapp_main:${server}`,
        state_key: `@account_whatsapp_main:${server}`,
        content: { membership: "join" },
      },
      { type: "m.room.message", room_id: "!portal:x", sender: anna, content: { body: "hi" } },
    ],
  });
  assert.deepEqual(invites, [
    {
      room: "!portal:x",
      invitee: `@account_whatsapp_main:${server}`,
      inviter: `@whatsappbot:${server}`,
    },
  ]);
});

test("derives account owners and bridges from configuration", () => {
  const configuration = loadRelayBotConfiguration({
    TEAM_MESSENGER_HOMESERVER_URL: "http://localhost:8008/",
    TEAM_MESSENGER_SERVER_NAME: server,
    TEAM_MESSENGER_AS_TOKEN: "a".repeat(64),
    TEAM_MESSENGER_HS_TOKEN: "b".repeat(64),
    TEAM_MESSENGER_ACCOUNTS: "whatsapp:main, telegram:maria",
    TEAM_MESSENGER_STAFF: `${anna},${petr}`,
  });
  assert.equal(configuration.homeserverUrl, "http://localhost:8008");
  assert.deepEqual(
    configuration.accounts.map(account => [account.ownerId, account.bridge.botId, account.bridge.commandPrefix]),
    [
      [`@account_whatsapp_main:${server}`, `@whatsappbot:${server}`, "!wa"],
      [`@account_telegram_maria:${server}`, `@telegrambot:${server}`, "!tg"],
    ],
  );
  assert.deepEqual([...configuration.staff], [anna, petr]);
});

test("rejects malformed account entries", () => {
  assert.throws(() =>
    loadRelayBotConfiguration({
      TEAM_MESSENGER_HOMESERVER_URL: "http://localhost:8008",
      TEAM_MESSENGER_SERVER_NAME: server,
      TEAM_MESSENGER_AS_TOKEN: "a".repeat(64),
      TEAM_MESSENGER_HS_TOKEN: "b".repeat(64),
      TEAM_MESSENGER_ACCOUNTS: "signal:main",
    }),
  );
});

test("classifies bridged rooms by what the account owner can do there", async () => {
  const { bridgedRoomKind } = await import("../dist/bridged-room-kind.js");
  const owner = `@account_telegram_maria:${server}`;
  const bridge = { type: "m.bridge", state_key: "telegram", content: {} };
  const create = { type: "m.room.create", state_key: "", content: {} };
  assert.equal(bridgedRoomKind([create, bridge], owner), "portal");
  assert.equal(
    bridgedRoomKind(
      [create, bridge, { type: "m.room.power_levels", state_key: "", content: { events_default: 0, invite: 0 } }],
      owner,
    ),
    "portal",
  );
  assert.equal(
    bridgedRoomKind(
      [
        create,
        bridge,
        {
          type: "m.room.power_levels",
          state_key: "",
          content: { users: { [owner]: 0 }, events: { "m.room.message": 42 }, invite: 50 },
        },
      ],
      owner,
    ),
    "read-only-portal",
  );
  assert.equal(bridgedRoomKind([{ ...create, content: { type: "m.space" } }], owner), "space");
  assert.equal(
    bridgedRoomKind(
      [
        { ...create, content: { type: "m.space" } },
        { type: "m.room.power_levels", state_key: "", content: { invite: 50 } },
      ],
      owner,
    ),
    "other",
  );
  assert.equal(bridgedRoomKind([create], owner), "other");
});

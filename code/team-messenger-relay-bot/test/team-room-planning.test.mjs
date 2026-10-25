import assert from "node:assert/strict";
import test from "node:test";

import { accountOwnerInvites } from "../dist/appservice-transaction.js";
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
  const telegram = { type: "m.room.member", state_key: `@telegram_777000:${server}`, content: {} };
  assert.equal(bridgedRoomKind([create, bridge, telegram], owner), "telegram-service-chat");
  const channel = { type: "m.bridge", state_key: "whatsapp", content: { channel: { id: "120363160757210405@newsletter" } } };
  const followerLevels = { type: "m.room.power_levels", state_key: "", content: { events_default: 50 } };
  assert.equal(bridgedRoomKind([create, channel, followerLevels], owner), "followed-channel");
  assert.equal(bridgedRoomKind([create, channel, { ...followerLevels, content: { events_default: 0 } }], owner), "portal");
  assert.equal(bridgedRoomKind([create, channel, { ...followerLevels, content: { events_default: 50, invite: 50 } }], owner), "read-only-portal");
});

test("staff get the kick level only in groups the account administers", async () => {
  const { staffToRaiseForRemoval } = await import("../dist/bridged-room-kind.js");
  const owner = `@account_telegram_maria:${server}`;
  const anna = `@anna:${server}`;
  const boris = `@boris:${server}`;
  const group = { type: "m.bridge", state_key: "telegram", content: {} };
  const dm = { type: "m.bridge", state_key: "telegram", content: { "com.beeper.room_type": "dm" } };
  const levels = users => ({
    type: "m.room.power_levels",
    state_key: "",
    content: { users, kick: 55, events: { "m.room.power_levels": 85 } },
  });
  assert.deepEqual(staffToRaiseForRemoval([group, levels({ [owner]: 95, [boris]: 55 })], owner, [anna, boris]), {
    level: 55,
    staff: [anna],
  });
  assert.equal(staffToRaiseForRemoval([group, levels({ [owner]: 95, [anna]: 55 })], owner, [anna]), undefined);
  assert.equal(staffToRaiseForRemoval([group, levels({ [owner]: 0 })], owner, [anna]), undefined);
  assert.equal(staffToRaiseForRemoval([dm, levels({ [owner]: 95 })], owner, [anna]), undefined);
  const whatsApp = (users, extra = {}) => ({ type: "m.room.power_levels", state_key: "", content: { users, events: { "m.room.power_levels": 50 }, ...extra } });
  assert.deepEqual(staffToRaiseForRemoval([group, whatsApp({ [owner]: 50 })], owner, [anna]), { level: 50, staff: [anna] });
  assert.deepEqual(staffToRaiseForRemoval([group, whatsApp({ [owner]: 75 }, { kick: 50, redact: 60 })], owner, [anna]), { level: 60, staff: [anna] });
  assert.equal(staffToRaiseForRemoval([group, whatsApp({ [owner]: 50 }, { redact: 60 })], owner, [anna]), undefined);
});

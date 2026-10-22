import assert from "node:assert/strict";
import test from "node:test";

import { staffTextMessage } from "../dist/appservice-transaction.js";
import { personIdentifier } from "../dist/element-chats/new-chat-users.js";
import { retireNewChatRoom } from "../dist/retired-new-chat-rooms.js";

const server = "messenger.test";

test("a phone number is read however staff type it", () => {
  assert.equal(personIdentifier("+1 (469) 555-12-34", "whatsapp"), "+14695551234");
  assert.equal(personIdentifier("14695551234", "whatsapp"), "+14695551234");
  assert.equal(personIdentifier("+44 7877 300139", "telegram"), "+447877300139");
  assert.equal(personIdentifier("12345", "whatsapp"), undefined);
});

test("Telegram also takes a username, WhatsApp does not", () => {
  assert.equal(personIdentifier("@anna_k", "telegram"), "@anna_k");
  assert.equal(personIdentifier("https://t.me/anna_k", "telegram"), "@anna_k");
  assert.equal(personIdentifier("anna_k", "telegram"), "@anna_k");
  assert.equal(personIdentifier("@anna_k", "whatsapp"), undefined);
});

test("only people's plain text reaches the bot's answer handler", () => {
  const message = (sender, msgtype = "m.text") => ({
    type: "m.room.message",
    room_id: "!room:messenger.test",
    sender,
    content: { msgtype, body: "2" },
  });
  assert.deepEqual(staffTextMessage(message("@anna:messenger.test"), server), { room: "!room:messenger.test", sender: "@anna:messenger.test", text: "2" });
  assert.equal(staffTextMessage(message("@account_whatsapp_main:messenger.test"), server), undefined);
  assert.equal(staffTextMessage(message("@anna:messenger.test", "m.notice"), server), undefined);
  assert.equal(staffTextMessage(message("@whatsapp_lid-1:messenger.test"), server), undefined);
});

test("the old «➕ Новый чат» room is unlisted, emptied and left once", async () => {
  const owner = `@account_whatsapp_main:${server}`;
  const calls = [];
  let stored = { roomId: "!new" };
  const client = {
    userAccountData: async () => stored,
    setUserAccountData: async (_owner, _type, content) => void (stored = content),
    sendState: async (space, type, key, content) => calls.push(["state", space, type, key, content]),
    members: async () => [
      { userId: owner, membership: "join" },
      { userId: `@anna:${server}`, membership: "join" },
      { userId: `@boris:${server}`, membership: "invite" },
      { userId: `@relay-bot:${server}`, membership: "join" },
    ],
    sendText: async (_room, text) => calls.push(["admin", text]),
    kick: async (room, userId) => calls.push(["kick", room, userId]),
    leave: async (room, userId) => calls.push(["leave", room, userId]),
  };
  const account = { ownerId: owner };
  await retireNewChatRoom(client, account, ["!space", undefined], "!admins", server);
  assert.deepEqual(calls, [
    ["state", "!space", "m.space.child", "!new", {}],
    ["admin", `!admin users force-leave-room @anna:${server} !new`],
    ["kick", "!new", `@boris:${server}`],
    ["leave", "!new", owner],
  ]);
  assert.deepEqual(stored, { roomId: "!new", retired: true });
  await retireNewChatRoom(client, account, ["!space"], "!admins", server);
  assert.equal(calls.length, 4, "a retired room is left alone");
});

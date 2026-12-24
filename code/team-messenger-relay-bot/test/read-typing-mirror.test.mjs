import assert from "node:assert/strict";
import test from "node:test";

import { startAppserviceServer } from "../dist/appservice-server.js";
import { appserviceTransactionSchema, ephemeralEvents } from "../dist/appservice-transaction.js";
import { ReadTypingMirror, staffActivity } from "../dist/element-chats/read-typing-mirror.js";

const server = "messenger.test";
const owner = `@account_whatsapp_wa-main:${server}`;
const anna = `@anna:${server}`;
const services = new Set([`@learning-center:${server}`, `@respond-io:${server}`]);

const receipt = (reads, room = "!chat") => ({ type: "m.receipt", room_id: room, content: reads });
const typing = (userIds, room = "!chat") => ({ type: "m.typing", room_id: room, content: { user_ids: userIds } });

test("receipts and typing come in the transaction's ephemeral list, under either name", () => {
  const body = appserviceTransactionSchema.parse({
    events: [],
    ephemeral: [typing([anna])],
    "de.sorunome.msc2409.ephemeral": [receipt({ $m: { "m.read": { [anna]: { ts: 1 } } } })],
  });
  assert.deepEqual(ephemeralEvents(body).map(event => event.type), ["m.typing", "m.receipt"]);
  assert.deepEqual(ephemeralEvents(appserviceTransactionSchema.parse({ events: [] })), []);
});

test("only people on staff count: not the owner, contacts, bots or service readers", () => {
  const reads = {
    $old: { "m.read": { [anna]: { ts: 1 } } },
    $new: { "m.read": { [`@boris:${server}`]: { ts: 5, thread_id: "main" } } },
    $thread: { "m.read": { [anna]: { ts: 9, thread_id: "$root" } } },
    $own: { "m.read": { [owner]: { ts: 10 }, [`@whatsapp_lid-1:${server}`]: { ts: 11 }, [`@learning-center:${server}`]: { ts: 12 } } },
  };
  assert.deepEqual(staffActivity(receipt(reads), server, owner, services), { kind: "read", eventId: "$new" });
  assert.equal(staffActivity(receipt({ $own: reads.$own }), server, owner, services), undefined);
  assert.equal(staffActivity(receipt({ $x: { "m.read": { "@anna:other.test": { ts: 1 } } } }), server, owner, services), undefined);
  assert.deepEqual(staffActivity(typing([`@whatsapp_lid-1:${server}`, anna]), server, owner, services), { kind: "typing", typing: true });
  assert.deepEqual(staffActivity(typing([owner, `@whatsapp_lid-1:${server}`]), server, owner, services), { kind: "typing", typing: false });
  assert.equal(staffActivity({ type: "m.presence", content: {} }, server, owner, services), undefined);
});

for (const network of ["whatsapp", "telegram"]) test(`${network} mirrors receipts, only Telegram mirrors typing`, async () => {
  const ownerId = owner.replace("whatsapp", network);
  const calls = [];
  const client = {
    sendReadReceipt: async (room, eventId, asUser) => calls.push(["read", room, eventId, asUser]),
    setTyping: async (room, asUser, isTyping, timeout) => calls.push(["typing", room, asUser, isTyping, timeout]),
  };
  let now = 0;
  const mirror = new ReadTypingMirror(client, server, room => (room === "!chat" ? ownerId : undefined), services, () => now);
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));

  mirror.handle(receipt({ $m1: { "m.read": { [anna]: { ts: 1 } } } }));
  mirror.handle(receipt({ $m1: { "m.read": { [`@boris:${server}`]: { ts: 2 } } } }));
  mirror.handle(receipt({ $m1: { "m.read": { [anna]: { ts: 1 } } } }, "!other"));
  await settle();
  assert.deepEqual(calls, [["read", "!chat", "$m1", ownerId]]);

  calls.length = 0;
  for (const [at, userIds] of [[0, [anna]], [5_000, [anna, owner]], [25_000, [anna, owner]], [26_000, [owner]], [27_000, []]]) {
    now = at;
    mirror.handle(typing(userIds));
    await settle();
  }
  assert.deepEqual(calls, network === "whatsapp" ? [] : [
    ["typing", "!chat", ownerId, true, 30_000],
    ["typing", "!chat", ownerId, true, 30_000],
    ["typing", "!chat", ownerId, false, 30_000],
  ]);
});

test("WhatsApp typing can be enabled explicitly", async () => {
  const calls = [];
  const mirror = new ReadTypingMirror({ setTyping: async (...args) => { calls.push(args); } }, server, () => owner, services, Date.now, true);
  mirror.handle(typing([anna]));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [["!chat", owner, true, 30_000]]);
});

test("a typing notice repeated under an id already seen still arrives; timeline events only once", async () => {
  const seen = { events: 0, ephemeral: 0 };
  const server = startAppserviceServer({
    host: "127.0.0.1",
    port: 0,
    homeserverToken: "hs",
    onInvite: async () => undefined,
    onContactInvite: () => undefined,
    onEvent: () => seen.events++,
    onEphemeral: () => seen.ephemeral++,
  });
  await new Promise(resolve => server.once("listening", resolve));
  const { port } = server.address();
  const body = JSON.stringify({
    events: [{ type: "m.room.message", event_id: "$m", room_id: "!chat", sender: anna, content: { msgtype: "m.text", body: "hi" } }],
    ephemeral: [typing([anna])],
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await fetch(`http://127.0.0.1:${port}/_matrix/app/v1/transactions/same?access_token=hs`, { method: "PUT", body });
    assert.equal(response.status, 200);
  }
  server.close();
  assert.deepEqual(seen, { events: 1, ephemeral: 2 });
});


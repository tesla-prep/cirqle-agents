import assert from "node:assert/strict";
import test from "node:test";

import { planMirror, ReactionMirror, reactionChange } from "../dist/element-chats/reaction-mirror.js";

const server = "messenger.test";
const owner = `@account_whatsapp_wa-main:${server}`;
const anna = `@anna:${server}`;
const boris = `@boris:${server}`;
const bridgeBot = `@whatsappbot:${server}`;

const reaction = (id, sender, key, target = "$msg") => ({
  type: "m.reaction",
  event_id: id,
  room_id: "!chat",
  sender,
  content: { "m.relates_to": { rel_type: "m.annotation", event_id: target, key } },
});
const redaction = (id, sender, redacts) => ({ type: "m.room.redaction", event_id: id, room_id: "!chat", sender, redacts, content: {} });

test("staff reactions and take-backs are mirrored; the bridge's redaction of a mirror is noticed", () => {
  assert.deepEqual(reactionChange(reaction("$a", anna, "👍"), server, owner), { kind: "added", staff: "$a", target: "$msg", key: "👍" });
  assert.deepEqual(reactionChange(redaction("$r", anna, "$a"), server, owner), { kind: "removed", staff: "$a" });
  assert.deepEqual(reactionChange(redaction("$r", bridgeBot, "$m1"), server, owner), { kind: "replaced", mirror: "$m1" });
  assert.equal(reactionChange(reaction("$o", owner, "👍"), server, owner), undefined);
  assert.equal(reactionChange(reaction("$c", `@whatsapp_lid-1:${server}`, "👍"), server, owner), undefined);
  assert.equal(reactionChange(redaction("$r", `@whatsappbot:other.test`, "$m1"), server, owner), undefined);
  assert.deepEqual(planMirror([{ staff: "$a", mirror: "$m1", target: "$msg", key: "👍" }], { kind: "replaced", mirror: "$m1" }), {});
});

test("after a colleague's reaction replaced the number's, the same emoji again is sent, not shared with the dead mirror", async () => {
  const data = new Map();
  const sent = [];
  const redacted = [];
  const client = {
    roomAccountData: async (room, type, asUser) => data.get(`${room}|${type}|${asUser}`),
    setRoomAccountData: async (room, type, asUser, content) => void data.set(`${room}|${type}|${asUser}`, content),
    sendEvent: async (room, type, content, asUser) => {
      sent.push([room, content["m.relates_to"].key, asUser]);
      return `$m${sent.length}`;
    },
    redact: async (room, eventId, asUser) => void redacted.push([room, eventId, asUser]),
  };
  const mirror = new ReactionMirror(client, server, room => (room === "!chat" ? owner : undefined));
  const settle = () => new Promise(resolve => setTimeout(resolve, 10));
  const log = console.log;
  console.log = () => undefined;
  try {
    mirror.handle(reaction("$a", anna, "👍"));
    await settle();
    mirror.handle(reaction("$b", boris, "❤️"));
    await settle();
    // WhatsApp keeps one reaction per person: the bridge redacts the number's 👍 ($m1) for its ❤️ ($m2)
    mirror.handle(redaction("$x", bridgeBot, "$m1"));
    await settle();
    mirror.handle(redaction("$y", boris, "$b"));
    await settle();
    mirror.handle(reaction("$c", `@clara:${server}`, "👍"));
    await settle();
    mirror.handle(redaction("$z", anna, "$a"));
    await settle();
  } finally {
    console.log = log;
  }
  assert.deepEqual(sent, [
    ["!chat", "👍", owner],
    ["!chat", "❤️", owner],
    ["!chat", "👍", owner],
  ]);
  // Boris's ❤️ is taken back from WhatsApp; Anna's old 👍 has nothing left to take back, Clara's stays
  assert.deepEqual(redacted, [["!chat", "$m2", owner]]);
  assert.deepEqual(
    data.get(`!chat|com.cirqle.team_messenger.reaction_mirrors|${owner}`).mirrors.map(entry => [entry.staff, entry.mirror]),
    [["$c", "$m3"]],
  );
});

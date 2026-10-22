import assert from "node:assert/strict";
import test from "node:test";

import { anotherNumberMessage, heldByAnotherNumber } from "../dist/account-logins.js";
import { ElementChatRefusal, ElementChats } from "../dist/element-chats/element-chats.js";
import { contactIdentifier, newChatUserId, newChatUserName, parseNewChatUserId, puppetContact } from "../dist/element-chats/new-chat-users.js";
import { planMirror, reactionChange } from "../dist/element-chats/reaction-mirror.js";

const server = "messenger.test";
const owner = `@account_whatsapp_wa-main:${server}`;
const anna = `@anna:${server}`;

test("a contact picked in Element names its inbox and what create_dm takes", () => {
  const cases = [
    [{ bridge: "whatsapp", accountName: "wa-main", identifier: "+14695551234" }, `@newchat_whatsapp_wa-main_=14695551234:${server}`],
    [{ bridge: "whatsapp", accountName: "wa-main", identifier: "lid-195799069757505" }, `@newchat_whatsapp_wa-main_lid-195799069757505:${server}`],
    [{ bridge: "telegram", accountName: "tg-447877300139", identifier: "@Anna_Cirqle" }, `@newchat_telegram_tg-447877300139_anna_cirqle:${server}`],
  ];
  for (const [user, id] of cases) {
    assert.equal(newChatUserId(user, server), id);
    const parsed = parseNewChatUserId(id, server);
    assert.equal(parsed.bridge, user.bridge);
    assert.equal(parsed.accountName, user.accountName);
  }
  assert.equal(parseNewChatUserId(cases[0][1], server).identifier, "+14695551234");
  assert.equal(parseNewChatUserId(cases[2][1], server).identifier, "anna_cirqle");
  assert.equal(parseNewChatUserId(`@newchat_whatsapp_wa-main_=1:other.test`, server), undefined);
  assert.equal(parseNewChatUserId(`@whatsapp_14695551234:${server}`, server), undefined);
  assert.equal(newChatUserId({ bridge: "whatsapp", accountName: "wa-main", identifier: "a b" }, server), undefined);
  assert.equal(contactIdentifier("whatsapp", "14695551234"), "+14695551234");
  assert.equal(contactIdentifier("whatsapp", "lid-1957"), "lid-1957");
  assert.equal(contactIdentifier("telegram", "123456789"), "123456789");
  assert.deepEqual(puppetContact(`@whatsapp_lid-1957:${server}`, server), { bridge: "whatsapp", identifier: "lid-1957" });
  assert.deepEqual(puppetContact(`@whatsapp_14695551234:${server}`, server), { bridge: "whatsapp", identifier: "+14695551234" });
  assert.equal(puppetContact(`@whatsappbot:${server}`, server), undefined);
  assert.equal(newChatUserName("+14695551234", "+14695551234", "Main #1"), "+14695551234 · Main #1");
  assert.equal(newChatUserName("Anna", "+14695551234", "Main #1"), "Anna, +14695551234 · Main #1");
  assert.equal(newChatUserName("+14695551234 (WA)", "+14695551234", "Main #1"), "+14695551234 · Main #1");
  assert.equal(newChatUserName("Anna (WA)", "+14695551234", "Main #1"), "Anna, +14695551234 · Main #1");
});

test("an account with a number refuses another one, whatever state the first is in", () => {
  const dead = { id: "16463313251", name: "+16463313251", loggedOut: true };
  assert.equal(heldByAnotherNumber([dead], "13026180314"), dead);
  assert.equal(heldByAnotherNumber([{ ...dead, loggedOut: false }], "13026180314")?.id, dead.id);
  assert.equal(heldByAnotherNumber([dead], dead.id), undefined);
  assert.equal(heldByAnotherNumber([], "13026180314"), undefined);
  assert.equal(
    anotherNumberMessage(dead),
    "В этом ящике уже есть номер +16463313251. Для нового номера создайте отдельный ящик в Directory.",
  );
});

test("staff reactions are mirrored once per emoji and taken back with the last one", () => {
  const reaction = (sender, eventId, key) => ({
    type: "m.reaction",
    event_id: eventId,
    room_id: "!chat",
    sender,
    content: { "m.relates_to": { rel_type: "m.annotation", event_id: "$msg", key } },
  });
  assert.deepEqual(reactionChange(reaction(anna, "$r1", "👍"), server, owner), { kind: "added", staff: "$r1", target: "$msg", key: "👍" });
  assert.equal(reactionChange(reaction(owner, "$r0", "👍"), server, owner), undefined);
  assert.equal(reactionChange(reaction(`@whatsapp_1469:${server}`, "$r0", "👍"), server, owner), undefined);
  const redaction = { type: "m.room.redaction", event_id: "$x", room_id: "!chat", sender: anna, content: { redacts: "$r1" } };
  assert.deepEqual(reactionChange(redaction, server, owner), { kind: "removed", staff: "$r1" });

  const mirrors = [{ staff: "$r1", mirror: "$m1", target: "$msg", key: "👍" }];
  assert.deepEqual(planMirror([], { kind: "added", staff: "$r1", target: "$msg", key: "👍" }), { send: { target: "$msg", key: "👍" } });
  assert.deepEqual(planMirror(mirrors, { kind: "added", staff: "$r2", target: "$msg", key: "👍" }), { reuse: "$m1" });
  assert.deepEqual(planMirror(mirrors, { kind: "removed", staff: "$r1" }), { redact: "$m1" });
  const shared = [...mirrors, { staff: "$r2", mirror: "$m1", target: "$msg", key: "👍" }];
  assert.deepEqual(planMirror(shared, { kind: "removed", staff: "$r1" }), {});
  assert.deepEqual(planMirror(mirrors, { kind: "removed", staff: "$other" }), {});
});

const room = { invite: [], isDirect: false, isPublic: false, name: undefined, parentSpace: undefined };

function chatsWith({ readers = [anna], loggedOut = false } = {}) {
  const calls = [];
  const account = {
    bridge: { name: "whatsapp", botId: `@whatsappbot:${server}`, commandPrefix: "!wa" },
    accountName: "wa-main",
    displayName: "Main #1",
    ownerId: owner,
  };
  const provisioning = {
    logins: async () => [{ id: "14695550000", name: "+14695550000", loggedOut, spaceRoom: "!space-main" }],
    createChannel: async (_owner, name, loginId) => {
      calls.push(["channel", name, loginId]);
      return { id: "c", mxid: "!channel" };
    },
    resolvePerson: async (_owner, identifier, openChat, loginId) => {
      calls.push(["resolve", identifier, openChat, loginId]);
      return { id: "lid-1", name: "Client", mxid: `@whatsapp_lid-1:${server}`, ...(openChat ? { dm_room_mxid: "!dm" } : {}) };
    },
    searchPeople: async (_owner, query, loginId) => {
      calls.push(["search", query, loginId]);
      return [{ id: "14695559999", name: "Anna Client" }];
    },
    createGroup: async (_owner, group, loginId) => {
      calls.push(["group", group, loginId]);
      return { id: "g", mxid: "!group" };
    },
  };
  const client = {
    ensureUser: async () => undefined,
    setDisplayName: async (user, name) => calls.push(["name", user, name]),
    members: async () => [{ userId: anna, membership: "join" }],
  };
  const chats = new ElementChats({
    client,
    staffClient: {},
    serverName: server,
    adminRoom: "!admins",
    provisioning: { whatsapp: provisioning, telegram: provisioning },
    registry: { list: async () => [account] },
    staff: { list: async () => [anna, `@boris:${server}`] },
    readers: { readers: async () => new Map([["whatsapp/wa-main", readers]]) },
    prepareChat: async (_account, room) => calls.push(["prepare", room]),
  });
  return { chats, calls };
}

test("Start chat with a contact opens the real chat through the inbox's connected number", async () => {
  const { chats, calls } = chatsWith();
  const contact = `@newchat_whatsapp_wa-main_=14695551234:${server}`;
  assert.deepEqual(await chats.openRoom(anna, { ...room, invite: [contact], isDirect: true }), { kind: "opened", room: "!dm" });
  assert.deepEqual(calls, [["resolve", "+14695551234", true, "14695550000"], ["prepare", "!dm"]]);
  assert.deepEqual(await chats.openRoom(anna, { ...room, invite: [`@boris:${server}`], isDirect: true }), { kind: "create" });
  // A contact Element suggests on its own goes through the person's only WhatsApp inbox.
  assert.deepEqual(await chats.openRoom(anna, { ...room, invite: [`@whatsapp_lid-9:${server}`], isDirect: true }), { kind: "opened", room: "!dm" });
  assert.deepEqual(calls.at(-2), ["resolve", "lid-9", true, "14695550000"]);
});

test("New room with contacts creates the group under its name", async () => {
  const { chats, calls } = chatsWith();
  const contacts = [`@newchat_whatsapp_wa-main_=14695551234:${server}`, `@newchat_whatsapp_wa-main_lid-7:${server}`];
  assert.deepEqual(await chats.openRoom(anna, { ...room, invite: contacts, name: "qa-Parents" }), { kind: "opened", room: "!group" });
  assert.deepEqual(calls.at(-2), ["group", { name: "qa-Parents", participants: [`@whatsapp_lid-1:${server}`, `@whatsapp_lid-1:${server}`] }, "14695550000"]);
});

test("someone who does not read the inbox, or a disconnected inbox, gets a refusal", async () => {
  const contact = `@newchat_whatsapp_wa-main_=14695551234:${server}`;
  await assert.rejects(chatsWith({ readers: [] }).chats.openRoom(anna, { ...room, invite: [contact], isDirect: true }), ElementChatRefusal);
  await assert.rejects(chatsWith({ loggedOut: true }).chats.openRoom(anna, { ...room, invite: [contact], isDirect: true }), ElementChatRefusal);
});

test("the search shows a typed number and matching contacts of the inboxes the person reads", async () => {
  const { chats } = chatsWith();
  assert.deepEqual(await chats.search(anna, "+1 469 555 1234"), [
    { user_id: `@newchat_whatsapp_wa-main_=14695551234:${server}`, display_name: "Client, +14695551234 · Main #1" },
    { user_id: `@newchat_whatsapp_wa-main_=14695559999:${server}`, display_name: "Anna Client, +14695559999 · Main #1" },
  ]);
  assert.deepEqual(await chatsWith({ readers: [] }).chats.search(anna, "+14695551234"), []);
  assert.deepEqual(await chatsWith().chats.search(`@stranger:${server}`, "+14695551234"), []);
});

test("a public New room becomes a WhatsApp channel through the space's or the only inbox", async () => {
  const { chats, calls } = chatsWith();
  const channel = { ...room, isPublic: true, name: "qa-канал" };
  assert.deepEqual(await chats.openRoom(anna, channel), { kind: "opened", room: "!channel" });
  assert.deepEqual(calls.slice(0, 2), [["channel", "qa-канал", "14695550000"], ["prepare", "!channel"]]);
  assert.deepEqual(await chats.openRoom(anna, { ...channel, parentSpace: "!space-main" }), { kind: "opened", room: "!channel" });
  // In another space, without a name's inbox, or private: a plain room.
  assert.deepEqual(await chats.openRoom(anna, { ...channel, parentSpace: "!other-space" }), { kind: "create" });
  assert.deepEqual(await chats.openRoom(anna, { ...channel, isPublic: false }), { kind: "create" });
  assert.deepEqual(await chatsWith({ readers: [] }).chats.openRoom(anna, channel), { kind: "create" });
  await assert.rejects(chats.openRoom(anna, { ...channel, name: " " }), ElementChatRefusal);
});

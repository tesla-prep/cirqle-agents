import assert from "node:assert/strict";
import test from "node:test";

import { anotherNumberMessage, heldByAnotherNumber } from "../dist/account-logins.js";
import { BridgeLoginError } from "../dist/account-connection/bridge-provisioning-client.js";
import { AppserviceEventWaiter, bridgeAnswer } from "../dist/element-chats/bridge-answers.js";
import { privateRoomBody } from "../dist/element-chats/client-api-proxy.js";
import { addMemberOutcome, channelRefusal, ElementChatRefusal, ElementChats } from "../dist/element-chats/element-chats.js";
import { inviteLinkRefusal, WhatsAppInviteLinks } from "../dist/element-chats/invite-links.js";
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

const sharedBook = [
  { number: "+14695559999", name: "qa-Anna Client", changed_by: anna, changed_at: 1 },
  { number: "+79181888877", name: "qa-Борис", changed_by: anna, changed_at: 2 },
];

function chatsWith({ readers = [anna], loggedOut = false, inboxes = 1, members = [{ userId: anna, membership: "join" }], homeserver = {}, book = sharedBook } = {}) {
  const calls = [];
  const events = new AppserviceEventWaiter();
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
    members: async () => members,
    roomState: async () => [{ type: "m.bridge", state_key: "whatsapp", content: {} }],
    bridgedChatId: async () => "120363000000000001@g.us",
    invite: async (room, user, asUser) => {
      calls.push(["invite", room, user, asUser]);
      homeserver.invite?.(events, room, user, asUser);
    },
    sendEvent: async (room, type, content, asUser) => {
      calls.push(["event", room, type, content, asUser]);
      const eventId = "$delete";
      homeserver.event?.(events, room, eventId, asUser);
      return eventId;
    },
    sendState: async (room, type, stateKey, content, asUser) => calls.push(["state", room, type, stateKey, content, asUser]),
    leave: async (room, asUser, reason) => calls.push(["leave", room, asUser, reason]),
  };
  const second = { ...account, accountName: "wa-second", displayName: "Second", ownerId: `@account_whatsapp_wa-second:${server}` };
  const accounts = inboxes === 2 ? [account, second] : [account];
  const chats = new ElementChats({
    client,
    staffClient: {},
    serverName: server,
    adminRoom: "!admins",
    provisioning: { whatsapp: provisioning, telegram: provisioning },
    registry: { list: async () => accounts },
    staff: { list: async () => [anna, `@boris:${server}`] },
    readers: { readers: async () => new Map([["whatsapp/wa-main", readers], ["whatsapp/wa-second", readers]]) },
    book: { list: async () => book },
    prepareChat: async (_account, room) => calls.push(["prepare", room]),
    events,
  });
  return { chats, calls, events };
}

/** The bridge's answer to an event, as tuwunel pushes it to the relay bot. */
function bridgeStatus(room, eventId, status, extra = {}) {
  return {
    type: "com.beeper.message_send_status",
    event_id: `$status-${eventId}`,
    room_id: room,
    sender: `@whatsappbot:${server}`,
    content: { status, "m.relates_to": { rel_type: "m.reference", event_id: eventId }, ...extra },
  };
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

test("the search shows a typed number alone, and contacts of the inboxes the person reads for a name", async () => {
  const { chats, calls } = chatsWith();
  assert.deepEqual(await chats.search(anna, "+1 469 555 1234"), [
    { user_id: `@newchat_whatsapp_wa-main_=14695551234:${server}`, display_name: "Client, +14695551234 · Main #1" },
  ]);
  assert.equal(calls.some(call => call[0] === "search"), false);
  assert.deepEqual(await chats.search(anna, "Anna"), [
    { user_id: `@newchat_whatsapp_wa-main_=14695559999:${server}`, display_name: "Anna Client, +14695559999 · Main #1" },
  ]);
  assert.deepEqual(await chatsWith({ readers: [] }).chats.search(anna, "+14695551234"), []);
  assert.deepEqual(await chatsWith().chats.search(`@stranger:${server}`, "+14695551234"), []);
});

test("with an empty shared book, typed digits give only that exact number, never the number's phone book", async () => {
  const { chats, calls } = chatsWith({ book: [] });
  assert.deepEqual(await chats.phoneBook(anna, "whatsapp", "wa-main"), []);
  assert.deepEqual(await chats.search(anna, "1888877"), [
    { user_id: `@newchat_whatsapp_wa-main_=1888877:${server}`, display_name: "Client, +1888877 · Main #1" },
  ]);
  assert.deepEqual(calls.filter(call => call[0] !== "name").map(call => call.slice(0, 2)), [["resolve", "+1888877"]]);
});

test("the phone book is the shared contact book, as the search's users of an inbox the person reads", async () => {
  const { chats, calls } = chatsWith();
  assert.deepEqual(await chats.phoneBook(anna, "whatsapp", "wa-main"), [
    { user_id: `@newchat_whatsapp_wa-main_=14695559999:${server}`, name: "qa-Anna Client", number: "+14695559999" },
    { user_id: `@newchat_whatsapp_wa-main_=79181888877:${server}`, name: "qa-Борис", number: "+79181888877" },
  ]);
  // The number's own phone book on its phone is never asked for.
  assert.deepEqual(calls, []);
  await assert.rejects(chatsWith({ readers: [] }).chats.phoneBook(anna, "whatsapp", "wa-main"), ElementChatRefusal);
  await assert.rejects(chatsWith({ loggedOut: true }).chats.phoneBook(anna, "whatsapp", "wa-main"), ElementChatRefusal);
  await assert.rejects(chatsWith().chats.phoneBook(anna, "whatsapp", "wa-other"), ElementChatRefusal);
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

test("with several WhatsApp inboxes, the room that asks which number is created private", async () => {
  const { chats } = chatsWith({ inboxes: 2 });
  const outcome = await chats.openRoom(anna, { ...room, isPublic: true, name: "qa-канал" });
  assert.equal(outcome.kind, "create");
  assert.equal(outcome.privately, true);
  const asked = JSON.parse(
    privateRoomBody(
      JSON.stringify({
        preset: "public_chat",
        visibility: "public",
        room_alias_name: "qa-kanal",
        name: "qa-канал",
        initial_state: [
          { type: "m.room.join_rules", state_key: "", content: { join_rule: "public" } },
          { type: "m.room.history_visibility", state_key: "", content: { history_visibility: "world_readable" } },
          { type: "m.space.parent", state_key: "!space-main", content: { via: [server] } },
        ],
      }),
    ),
  );
  assert.deepEqual(asked, {
    preset: "private_chat",
    name: "qa-канал",
    initial_state: [{ type: "m.space.parent", state_key: "!space-main", content: { via: [server] } }],
  });
});

test("a channel WhatsApp refuses comes back as a refusal people can read", async () => {
  const { chats } = chatsWith();
  chats.deps.provisioning.whatsapp.createChannel = async () => {
    throw new Error("Internal error creating group");
  };
  await assert.rejects(chats.openRoom(anna, { ...room, isPublic: true, name: "qa" }), error => {
    assert.ok(error instanceof ElementChatRefusal);
    assert.equal(error.message, channelRefusal("Main #1"));
    return true;
  });
});

test("Add member: the contact's stand-in leaves with how WhatsApp answered the owner's invite", async () => {
  const contact = `@newchat_whatsapp_wa-main_=14695551234:${server}`;
  const answers = {
    added: [{ status: "SUCCESS" }, { outcome: "added", contact: "+14695551234", member: `@whatsapp_lid-1:${server}` }],
    privacy: [
      { status: "FAIL_RETRIABLE", internal_error: "failed to change participant: code 403" },
      {
        outcome: "failed",
        contact: "+14695551234",
        member: `@whatsapp_lid-1:${server}`,
        error: "privacy",
        message: "Their privacy settings don't let others add them to groups. Send them an invite link from the phone.",
      },
    ],
  };
  for (const [status, expected] of Object.values(answers)) {
    const { chats, calls } = chatsWith({
      homeserver: {
        invite: (events, inRoom, user, asUser) => {
          const invite = { type: "m.room.member", event_id: "$invite", room_id: inRoom, sender: asUser, state_key: user, content: { membership: "invite" } };
          // Both arrive in one transaction: the answer is recognised by the invite seen just before it.
          events.handle(invite);
          events.handle(bridgeStatus(inRoom, "$invite", status.status, status));
        },
      },
    });
    await chats.handleInvite({ room: "!group", invitee: contact, inviter: anna, isDirect: false });
    const told = calls.find(call => call[0] === "state");
    assert.deepEqual(told.slice(1, 4), ["!group", "m.room.member", contact]);
    assert.equal(told[5], contact);
    assert.deepEqual(told[4]["com.cirqle.add_member"], expected);
    assert.equal(told[4].membership, "leave");
    assert.equal(told[4].reason, expected.message);
  }
});

test("Add member outcomes name WhatsApp's refusals and say when the bridge is silent", () => {
  const answer = (code, ok = false) => ({ eventId: "$i", ok, message: undefined, internalError: code ? `failed to change participant: code ${code}` : undefined });
  assert.equal(addMemberOutcome("+1", "@m", answer("408")).error, "recently_left");
  assert.equal(addMemberOutcome("+1", "@m", answer("409")).error, "already_member");
  assert.equal(addMemberOutcome("+1", "@m", answer("401")).error, "not_admin");
  assert.deepEqual(addMemberOutcome("+1", "@m", answer("500")), {
    outcome: "failed",
    contact: "+1",
    member: "@m",
    error: "failed",
    message: "failed to change participant: code 500",
  });
  assert.equal(addMemberOutcome("+1", "@m", undefined).outcome, "unknown");
  assert.equal(bridgeAnswer(bridgeStatus("!r", "$e", "PENDING")), undefined);
  assert.deepEqual(bridgeAnswer(bridgeStatus("!r", "$e", "FAIL_PERMANENT", { message: "too old" })), {
    eventId: "$e",
    ok: false,
    message: "too old",
    internalError: undefined,
  });
});

test("Leave group: the number leaves through the bridge and the room goes for everyone", async () => {
  const ownerIn = [
    { userId: anna, membership: "join" },
    { userId: owner, membership: "join" },
  ];
  const { chats, calls } = chatsWith({
    members: ownerIn,
    homeserver: {
      event: (events, inRoom) =>
        setTimeout(() =>
          events.handle({
            type: "m.room.member",
            event_id: "$kick",
            room_id: inRoom,
            sender: `@whatsappbot:${server}`,
            state_key: owner,
            content: { membership: "leave", reason: "Deleting portal" },
          }),
        ),
    },
  });
  await chats.leaveGroup(anna, "!group");
  assert.deepEqual(calls.at(-1), ["event", "!group", "com.beeper.delete_chat", { "com.cirqle.keep_on_phone": true }, owner]);
});

test("Leave group refuses what WhatsApp would not do and passes on the bridge's refusal", async () => {
  const ownerIn = [{ userId: owner, membership: "join" }];
  const failing = chatsWith({
    members: ownerIn,
    homeserver: { event: (events, inRoom, eventId) => events.handle(bridgeStatus(inRoom, eventId, "FAIL_RETRIABLE", { internal_error: "failed to leave group before deleting chat: 401" })) },
  });
  await assert.rejects(failing.chats.leaveGroup(anna, "!group"), error => error instanceof ElementChatRefusal && error.status === 502 && /401/.test(error.message));

  const reader = chatsWith({ members: ownerIn, readers: [] });
  await assert.rejects(reader.chats.leaveGroup(anna, "!group"), error => error instanceof ElementChatRefusal && error.status === 403);

  const dm = chatsWith({ members: ownerIn });
  dm.chats.deps.client.bridgedChatId = async () => "14695551234@s.whatsapp.net";
  await assert.rejects(dm.chats.leaveGroup(anna, "!dm"), /Only WhatsApp groups/);
  dm.chats.deps.client.bridgedChatId = async () => "120363000000000002@newsletter";
  await assert.rejects(dm.chats.leaveGroup(anna, "!channel"), /channels/);

  const shared = chatsWith({ members: [...ownerIn, { userId: `@account_whatsapp_wa-second:${server}`, membership: "join" }], inboxes: 2 });
  await assert.rejects(shared.chats.leaveGroup(anna, "!group"), error => error.status === 409 && /Second/.test(error.message));
  assert.equal(shared.calls.some(call => call[0] === "event"), false);
});


test("Add member of someone already in the group says so without asking the bridge", async () => {
  const contact = `@newchat_whatsapp_wa-main_=14695551234:${server}`;
  const { chats, calls } = chatsWith({ members: [{ userId: anna, membership: "join" }, { userId: `@whatsapp_lid-1:${server}`, membership: "join" }] });
  await chats.handleInvite({ room: "!group", invitee: contact, inviter: anna, isDirect: false });
  assert.equal(calls.some(call => call[0] === "invite"), false);
  const told = calls.find(call => call[0] === "state");
  assert.equal(told[4]["com.cirqle.add_member"].error, "already_member");
  assert.equal(told[4].reason, "They are already in this group.");
});


test("Make group admin: an admin number the person reads promotes the member and waits for the room to show it", async () => {
  const member = `@whatsapp_lid-1:${server}`;
  const { chats, calls } = chatsWith();
  const group = groupState({ [owner]: 50 });
  chats.deps.client.roomState = async () => group;
  let checks = 0;
  chats.deps.client.stateEvent = async () => ({ users: { [owner]: 50, ...(++checks > 1 ? { [member]: 50 } : {}) } });
  chats.deps.provisioning.whatsapp.setGroupAdmin = async (asOwner, loginId, change) => calls.push(["admin", asOwner, loginId, change]);
  await chats.setGroupAdmin(anna, "!group", member, true);
  assert.deepEqual(calls, [["admin", owner, "14695550000", { room: "!group", participant: member, admin: true }]]);
  assert.equal(checks, 2);
});

test("Make group admin refuses what WhatsApp would not do and passes on the bridge's refusal", async () => {
  const member = `@whatsapp_lid-1:${server}`;
  const refusal = async (chats, participant = member, admin = true) => {
    const error = await chats.setGroupAdmin(anna, "!group", participant, admin).then(() => undefined, error => error);
    assert.ok(error instanceof ElementChatRefusal, String(error));
    return error;
  };
  const notAdmin = chatsWith();
  notAdmin.chats.deps.client.roomState = async () => groupState({ [owner]: 0 });
  assert.equal((await refusal(notAdmin.chats)).status, 403);

  const reader = chatsWith({ readers: [] });
  reader.chats.deps.client.roomState = async () => groupState({ [owner]: 50 });
  assert.equal((await refusal(reader.chats)).status, 403);

  const admin = chatsWith();
  admin.chats.deps.client.roomState = async () => groupState({ [owner]: 50 });
  assert.match((await refusal(admin.chats, owner)).message, /own admin role/);
  assert.match((await refusal(admin.chats, anna)).message, /not in this WhatsApp group/);
  assert.match((await refusal(admin.chats, `@whatsapp_lid-2:${server}`)).message, /not in this WhatsApp group/);
  admin.chats.deps.client.roomState = async () => groupState({ [owner]: 50 }, "14695551234@s.whatsapp.net");
  assert.match((await refusal(admin.chats)).message, /Only WhatsApp groups/);

  const failing = chatsWith();
  failing.chats.deps.client.roomState = async () => groupState({ [owner]: 50 });
  failing.chats.deps.provisioning.whatsapp.setGroupAdmin = async () => {
    throw new BridgeLoginError("WhatsApp refused (code 403)", false, 502);
  };
  const failed = await refusal(failing.chats, member, false);
  assert.equal(failed.status, 502);
  assert.match(failed.message, /code 403/);
});

/** A WhatsApp group with the owner, Anna and one member, and these power levels. */
function groupState(users, chatId = "120363000000000001@g.us") {
  const member = userId => ({ type: "m.room.member", state_key: userId, content: { membership: "join" } });
  return [
    { type: "m.bridge", state_key: "whatsapp", content: { channel: { id: chatId } } },
    { type: "m.room.power_levels", state_key: "", content: { users } },
    member(owner),
    member(anna),
    member(`@whatsapp_lid-1:${server}`),
  ];
}
test("Invite to group via link: ElementChats hands over the person's numbers in the room and which are connected", async () => {
  const { chats } = chatsWith({ inboxes: 2 });
  const second = `@account_whatsapp_wa-second:${server}`;
  const handed = [];
  chats.deps.inviteLinks = { link: async (...args) => (handed.push(args), "https://chat.whatsapp.com/Abc") };
  chats.deps.client.roomState = async (_room, asUser) => (asUser === second ? [] : groupState({ [owner]: 50 }));
  assert.equal(await chats.inviteLink(anna, "!group", true), "https://chat.whatsapp.com/Abc");
  const [[userId, room, numbers, connected, reset]] = handed;
  assert.deepEqual([userId, room, reset], [anna, "!group", true]);
  assert.deepEqual(numbers.inRoom.map(account => account.ownerId), [owner]);
  assert.deepEqual(connected.map(account => account.ownerId), [owner]);
  const offline = chatsWith({ loggedOut: true });
  offline.chats.deps.inviteLinks = chats.deps.inviteLinks;
  offline.chats.deps.client.roomState = async () => groupState({ [owner]: 50 });
  await offline.chats.inviteLink(anna, "!group", false);
  assert.deepEqual(handed[1][3], []);
});

/** WhatsAppInviteLinks with a bridge that answers each command as `answer(command, eventId)` says. */
function inviteLinksWith(answer, waitMs = 1000, busyMs = 1000) {
  const events = new AppserviceEventWaiter();
  const bridge = { name: "whatsapp", botId: `@whatsappbot:${server}`, commandPrefix: "!wa" };
  const commands = [];
  const bot = (type, content) => ({ type, room_id: "!commands", sender: bridge.botId, content });
  const say = {
    notice: body => bot("m.room.message", { msgtype: "m.notice", body }),
    greeting: body => bot("m.room.message", { msgtype: "m.text", body }),
    status: eventId => bot("com.beeper.message_send_status", { status: "SUCCESS", "m.relates_to": { rel_type: "m.reference", event_id: eventId } }),
  };
  const client = {
    sendEvent: async (room, type, content, asUser) => {
      const eventId = `$command-${commands.length + 1}`;
      commands.push([room, content.body, asUser]);
      const { now = [], later = [] } = answer(content.body, eventId, say);
      for (const event of now) events.handle(event);
      if (later.length) setTimeout(() => later.forEach(event => events.handle(event)), 5);
      return eventId;
    },
  };
  const links = new WhatsAppInviteLinks(client, { commandRoom: async () => "!commands" }, events, `@relay-bot:${server}`, waitMs, busyMs);
  return { links, commands, bridge, events };
}

const numbersIn = (accounts, users, chatId) => ({ state: groupState(users, chatId), inRoom: accounts });

test("Invite to group via link: through an admin number when there is one, reset only by an admin", async () => {
  const { links, commands, bridge } = inviteLinksWith((_body, eventId, say) => ({ later: [say.notice("https://chat.whatsapp.com/Abc"), say.status(eventId)] }));
  const main = { bridge, accountName: "wa-main", displayName: "Main #1", ownerId: owner };
  const second = { bridge, accountName: "wa-second", displayName: "Second", ownerId: `@account_whatsapp_wa-second:${server}` };
  const both = [main, second];
  assert.equal(await links.link(anna, "!group", numbersIn(both, { [second.ownerId]: 50 }), both, false), "https://chat.whatsapp.com/Abc");
  await links.link(anna, "!group", numbersIn(both, { [second.ownerId]: 50 }), both, true);
  await links.link(anna, "!group", numbersIn(both, {}), both, false);
  assert.deepEqual(commands, [
    ["!commands", `!wa sudo ${second.ownerId} doin !group invite-link`, `@relay-bot:${server}`],
    ["!commands", `!wa sudo ${second.ownerId} doin !group invite-link --reset`, `@relay-bot:${server}`],
    ["!commands", `!wa sudo ${owner} doin !group invite-link`, `@relay-bot:${server}`],
  ]);
  await assert.rejects(links.link(anna, "!group", numbersIn(both, {}), both, true), error => error instanceof ElementChatRefusal && error.status === 403);
  await assert.rejects(links.link(anna, "!dm", numbersIn(both, {}, "14695551234@s.whatsapp.net"), both, false), /Only WhatsApp groups and communities/);
  await assert.rejects(links.link(anna, "!group", numbersIn(both, {}), [], false), /not connected/);
  await assert.rejects(links.link(anna, "!group", numbersIn([], {}), [], false), error => error.status === 403);
  assert.equal(commands.length, 3);
});

test("invite links: only the bot's last notice before the status of our own command is the answer", async () => {
  const main = account => ({ bridge: account, accountName: "wa-main", displayName: "Main #1", ownerId: owner });
  const group = (links, bridge) => links.link(anna, "!group", numbersIn([main(bridge)], { [owner]: 50 }), [main(bridge)], false);

  // a greeting, and a command sent before a restart answered late: neither is ours
  const noise = inviteLinksWith((_body, eventId, say) => ({
    later: [say.greeting("Hello, I'm a WhatsApp bridge bot"), say.notice("https://chat.whatsapp.com/Other"), say.status("$before-restart"), say.notice("https://chat.whatsapp.com/Ours"), say.status(eventId)],
  }));
  assert.equal(await group(noise.links, noise.bridge), "https://chat.whatsapp.com/Ours");

  // the bridge answers before our send returns
  const early = inviteLinksWith((_body, eventId, say) => ({ now: [say.notice("https://chat.whatsapp.com/Early"), say.status(eventId)] }));
  assert.equal(await group(early.links, early.bridge), "https://chat.whatsapp.com/Early");

  // a notice with no status is no answer, and comes late to nobody
  let first;
  const silent = inviteLinksWith((_body, eventId, say) => {
    if (!first) {
      first = eventId;
      return { later: [say.notice("https://chat.whatsapp.com/Late")] };
    }
    return { later: [say.status(first), say.notice("https://chat.whatsapp.com/Second"), say.status(eventId)] };
  }, 50, 100);
  await assert.rejects(group(silent.links, silent.bridge), error => error instanceof ElementChatRefusal && error.status === 504);
  assert.equal(await group(silent.links, silent.bridge), "https://chat.whatsapp.com/Second");

  const refused = inviteLinksWith((_body, eventId, say) => ({
    later: [say.notice("Failed to get invite link: you don't have the permission to get the group's invite link"), say.status(eventId)],
  }));
  const error = await group(refused.links, refused.bridge).then(() => undefined, error => error);
  assert.equal(error.status, 502);
  assert.match(error.message, /only group admins share this group's link, and Main #1 is not one/);
  assert.match(inviteLinkRefusal("Failed to get invite link: client is nil", "Main #1"), /didn't give the link: client is nil/);
});

test("invite links: after a 504 the next command waits until the bridge has answered the last one", async () => {
  let lateAnswer;
  const { links, commands, bridge, events } = inviteLinksWith((_body, eventId, say) => {
    if (commands.length === 1) {
      lateAnswer = [say.notice("https://chat.whatsapp.com/GroupA"), say.status(eventId)];
      return {};
    }
    return { now: [say.notice("https://chat.whatsapp.com/GroupB"), say.status(eventId)] };
  }, 50);
  const main = { bridge, accountName: "wa-main", displayName: "Main #1", ownerId: owner };
  const group = chat => links.link(anna, chat, numbersIn([main], { [owner]: 50 }), [main], false);

  await assert.rejects(group("!group-a"), error => error instanceof ElementChatRefusal && error.status === 504);
  const second = group("!group-b");
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(commands.length, 1);
  lateAnswer.forEach(event => events.handle(event));
  assert.equal(await second, "https://chat.whatsapp.com/GroupB");
  assert.deepEqual(commands.map(([, body]) => body), [`!wa sudo ${owner} doin !group-a invite-link`, `!wa sudo ${owner} doin !group-b invite-link`]);
});

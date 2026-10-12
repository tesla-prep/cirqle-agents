import assert from "node:assert/strict";
import test from "node:test";

import { staffTextMessage } from "../dist/appservice-transaction.js";
import { ghostMembershipChange } from "../dist/group-membership-relay.js";
import { newChatHelp, parseNewChatCommand, personIdentifier } from "../dist/new-chat-room/new-chat-commands.js";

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

test("a message is a chat, a group or a request for help", () => {
  assert.deepEqual(parseNewChatCommand("+14695551234", "whatsapp"), { kind: "chat", person: "+14695551234" });
  assert.deepEqual(parseNewChatCommand("группа Parents 7B: +14695551234, +1 214 555 0000", "whatsapp"), {
    kind: "group",
    name: "Parents 7B",
    people: ["+14695551234", "+12145550000"],
  });
  assert.deepEqual(parseNewChatCommand("Group SAT club: @anna_k; +447877300139", "telegram"), {
    kind: "group",
    name: "SAT club",
    people: ["@anna_k", "+447877300139"],
  });
  assert.deepEqual(parseNewChatCommand("привет", "whatsapp"), { kind: "help" });
  assert.equal(parseNewChatCommand("группа Parents: +1469, кто-то", "whatsapp").kind, "help");
  assert.match(parseNewChatCommand("группа Parents: кто-то", "whatsapp").problem ?? "", /кто-то/);
});

test("the help names a username only where the network has them", () => {
  assert.match(newChatHelp("telegram"), /@anna/);
  assert.doesNotMatch(newChatHelp("whatsapp"), /username/);
});

const member = (sender, target, membership) => ({
  type: "m.room.member",
  room_id: "!group:messenger.test",
  sender,
  state_key: target,
  content: { membership },
});

test("staff inviting or removing a WhatsApp or Telegram person is repeated by the owner", () => {
  assert.deepEqual(ghostMembershipChange(member("@anna:messenger.test", "@whatsapp_lid-123:messenger.test", "invite"), server), {
    room: "!group:messenger.test",
    ghost: "@whatsapp_lid-123:messenger.test",
    bridge: "whatsapp",
    change: "add",
  });
  assert.equal(
    ghostMembershipChange(member("@anna:messenger.test", "@telegram_42:messenger.test", "leave"), server)?.change,
    "remove",
  );
});

test("the owner's own changes, the bridge's reverts, people leaving and staff changes are left alone", () => {
  const ghost = "@whatsapp_lid-123:messenger.test";
  assert.equal(ghostMembershipChange(member("@account_whatsapp_main:messenger.test", ghost, "invite"), server), undefined);
  assert.equal(ghostMembershipChange(member("@whatsappbot:messenger.test", ghost, "leave"), server), undefined);
  assert.equal(ghostMembershipChange(member(ghost, ghost, "leave"), server), undefined);
  assert.equal(ghostMembershipChange(member("@anna:messenger.test", "@petr:messenger.test", "invite"), server), undefined);
  assert.equal(ghostMembershipChange(member("@anna:elsewhere.test", ghost, "invite"), server), undefined);
});

test("only people's plain text reaches the new chat room handler", () => {
  const message = (sender, msgtype = "m.text") => ({
    type: "m.room.message",
    room_id: "!new:messenger.test",
    sender,
    content: { msgtype, body: "+14695551234" },
  });
  assert.deepEqual(staffTextMessage(message("@anna:messenger.test"), server), { room: "!new:messenger.test", text: "+14695551234" });
  assert.equal(staffTextMessage(message("@account_whatsapp_main:messenger.test"), server), undefined);
  assert.equal(staffTextMessage(message("@anna:messenger.test", "m.notice"), server), undefined);
  assert.equal(staffTextMessage(message("@whatsapp_lid-1:messenger.test"), server), undefined);
});

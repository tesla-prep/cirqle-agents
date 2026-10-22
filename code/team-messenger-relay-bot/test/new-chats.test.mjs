import assert from "node:assert/strict";
import test from "node:test";

import { staffTextMessage } from "../dist/appservice-transaction.js";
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
  assert.deepEqual(parseNewChatCommand("группа Демо: родители 7B: @anna", "telegram"), {
    kind: "group",
    name: "Демо: родители 7B",
    people: ["@anna"],
  });
  assert.deepEqual(parseNewChatCommand("группа SAT club: https://t.me/anna_k, +14695551234", "telegram"), {
    kind: "group",
    name: "SAT club",
    people: ["@anna_k", "+14695551234"],
  });
  assert.deepEqual(parseNewChatCommand("привет", "whatsapp"), { kind: "help" });
  assert.equal(parseNewChatCommand("группа Parents: +1469, кто-то", "whatsapp").kind, "help");
  assert.match(parseNewChatCommand("группа Parents: кто-то", "whatsapp").problem ?? "", /кто-то/);
});

test("the help names a username only where the network has them", () => {
  assert.match(newChatHelp("telegram"), /@anna/);
  assert.doesNotMatch(newChatHelp("whatsapp"), /username/);
});

test("only people's plain text reaches the new chat room handler", () => {
  const message = (sender, msgtype = "m.text") => ({
    type: "m.room.message",
    room_id: "!new:messenger.test",
    sender,
    content: { msgtype, body: "+14695551234" },
  });
  assert.deepEqual(staffTextMessage(message("@anna:messenger.test"), server), { room: "!new:messenger.test", sender: "@anna:messenger.test", text: "+14695551234" });
  assert.equal(staffTextMessage(message("@account_whatsapp_main:messenger.test"), server), undefined);
  assert.equal(staffTextMessage(message("@anna:messenger.test", "m.notice"), server), undefined);
  assert.equal(staffTextMessage(message("@whatsapp_lid-1:messenger.test"), server), undefined);
});

test("the form is pinned on top and knows the network and Element's theme", async () => {
  const { newChatWidget } = await import("../dist/new-chat-room/new-chat-widget.js");
  const { widget, layout } = newChatWidget("https://connect.messenger.test", "telegram", "@account_telegram_maria:messenger.test");
  assert.equal(widget.url, "https://connect.messenger.test/widget/new-chat?bridge=telegram&theme=$org.matrix.msc2873.client_theme");
  assert.equal(widget.creatorUserId, "@account_telegram_maria:messenger.test");
  assert.deepEqual(layout.widgets[widget.id], { container: "top", index: 0, width: 100, height: 40 });
});

import assert from "node:assert/strict";
import test from "node:test";

import { newChatHelp, parseNewChatCommand } from "../dist/new-chat-room/new-chat-commands.js";
import { parseNewChannelCommand } from "../dist/new-chat-room/new-channel.js";

test("«канал Name» asks for a WhatsApp channel", () => {
  assert.deepEqual(parseNewChannelCommand("канал Новости школы", "whatsapp"), { name: "Новости школы" });
  assert.deepEqual(parseNewChannelCommand("  Channel  SAT: tips ", "whatsapp"), { name: "SAT: tips" });
  assert.deepEqual(parseNewChannelCommand("КАНАЛ qa-канал", "whatsapp"), { name: "qa-канал" });
});

test("anything else is not a channel, and Telegram has none", () => {
  assert.equal(parseNewChannelCommand("канал", "whatsapp"), undefined);
  assert.equal(parseNewChannelCommand("каналы школы", "whatsapp"), undefined);
  assert.equal(parseNewChannelCommand("группа канал: +14695551234", "whatsapp"), undefined);
  assert.equal(parseNewChannelCommand("+14695551234", "whatsapp"), undefined);
  assert.equal(parseNewChannelCommand("канал Новости", "telegram"), undefined);
  assert.equal(parseNewChatCommand("группа канал: +14695551234", "whatsapp").kind, "group");
});

test("the help explains channels on WhatsApp only", () => {
  assert.match(newChatHelp("whatsapp"), /канал Новости школы/);
  assert.doesNotMatch(newChatHelp("telegram"), /канал/);
});

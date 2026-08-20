import assert from "node:assert/strict";
import test from "node:test";

import { TelegramThinkingMessage } from "../dist/telegram-thinking-message.js";

test("waits for an active refresh before deleting the thinking message", async () => {
  const events = [];
  let finishSend;
  const sendFinished = new Promise(resolve => {
    finishSend = resolve;
  });
  const thinkingMessage = new TelegramThinkingMessage("codex", {
    async send(message) {
      assert.match(message.html, /^<footer>Thinking · <code>Codex<\/code>/);
      assert.doesNotMatch(message.html, /tg-thinking/);
      events.push("send_started");
      await sendFinished;
      events.push("send_finished");
      return 42;
    },
    async edit() {
      events.push("edited");
    },
    async delete(messageId) {
      events.push(`deleted:${messageId}`);
    },
  });

  const starting = thinkingMessage.start();
  await Promise.resolve();
  const stopping = thinkingMessage.stop();
  await Promise.resolve();
  assert.deepEqual(events, ["send_started"]);

  finishSend();
  await Promise.all([starting, stopping]);
  assert.deepEqual(events, ["send_started", "send_finished", "deleted:42"]);
});

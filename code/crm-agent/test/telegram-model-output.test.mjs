import assert from "node:assert/strict";
import test from "node:test";

import { parseTelegramModelOutput } from "../dist/telegram-model-output.js";

test("accepts a bounded conversational reply", () => {
  assert.deepEqual(parseTelegramModelOutput("CHAT: Привет! Чем помочь с CRM?"), {
    kind: "conversation",
    message: "Привет! Чем помочь с CRM?",
  });
});

test("accepts a bounded clarification question", () => {
  assert.deepEqual(parseTelegramModelOutput("CLARIFY: Какой контакт нужно обновить?"), {
    kind: "clarification",
    question: "Какой контакт нужно обновить?",
  });
});

test("rejects unmarked model prose", () => {
  assert.equal(parseTelegramModelOutput("Запись CRM обновлена."), undefined);
});

test("rejects empty and oversized marked replies", () => {
  assert.equal(parseTelegramModelOutput("CHAT: "), undefined);
  assert.equal(parseTelegramModelOutput(`CHAT: ${"a".repeat(1_001)}`), undefined);
});

import assert from "node:assert/strict";
import test from "node:test";

import { parseTelegramModelOutput } from "../dist/telegram-model-output.js";

test("accepts a bounded conversational reply", () => {
  assert.deepEqual(parseTelegramModelOutput("Привет! Чем помочь с CRM?"), {
    kind: "conversation",
    message: "Привет! Чем помочь с CRM?",
  });
});

test("accepts a natural clarification question as conversation", () => {
  assert.deepEqual(parseTelegramModelOutput("Какой контакт нужно обновить?"), {
    kind: "conversation",
    message: "Какой контакт нужно обновить?",
  });
});

test("rejects empty and oversized replies", () => {
  assert.equal(parseTelegramModelOutput("  "), undefined);
  assert.equal(parseTelegramModelOutput("a".repeat(1_001)), undefined);
});

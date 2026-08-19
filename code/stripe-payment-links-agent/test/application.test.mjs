import assert from "node:assert/strict";
import test from "node:test";

import { StripePaymentLinksApplication } from "../dist/application.js";

function configuration() {
  return {
    temporal: {
      address: "localhost:7233",
      namespace: "default",
      taskQueue: "stripe-payment-links-v1",
      rpcTimeoutMs: 1000,
    },
    modelName: "codex",
    telegramBotToken: "test-token",
    allowedTelegramUserIds: new Set([7]),
    limits: {
      maxTextCharacters: 100,
      maxConcurrentRuns: 1,
      workflowIdleTimeoutMs: 1000,
      runTimeoutMs: 1000,
    },
  };
}

test("authorises the sender before starting durable work", async () => {
  let calls = 0;
  const temporal = {
    async executeTurn() {
      calls += 1;
      return { status: "failed", reason: "unavailable" };
    },
  };
  const application = new StripePaymentLinksApplication(
    configuration(),
    temporal,
  );

  assert.deepEqual(
    await application.handleTelegramText({
      chatId: 1,
      messageId: 2,
      senderUserId: 8,
      text: "September bootcamp 1500 EUR",
    }),
    { status: "unauthorized" },
  );
  assert.equal(calls, 0);
});

test("rejects oversized text before starting durable work", async () => {
  let calls = 0;
  const temporal = {
    async executeTurn() {
      calls += 1;
      return { status: "failed", reason: "unavailable" };
    },
  };
  const application = new StripePaymentLinksApplication(
    configuration(),
    temporal,
  );

  const result = await application.handleTelegramText({
    chatId: 1,
    messageId: 2,
    senderUserId: 7,
    text: "x".repeat(101),
  });
  assert.deepEqual(result, { status: "invalid_text" });
  assert.equal(calls, 0);
});

test("allows one active run and releases admission on completion", async () => {
  let release;
  const pending = new Promise(resolve => {
    release = resolve;
  });
  let calls = 0;
  const temporal = {
    async executeTurn() {
      calls += 1;
      if (calls === 1) await pending;
      return { status: "failed", reason: "unavailable" };
    },
  };
  const application = new StripePaymentLinksApplication(
    configuration(),
    temporal,
  );
  const first = application.handleTelegramText({
    chatId: 1,
    messageId: 2,
    senderUserId: 7,
    text: "September bootcamp 1500 EUR",
  });
  await Promise.resolve();
  const busy = await application.handleTelegramText({
    chatId: 2,
    messageId: 3,
    senderUserId: 7,
    text: "Another course 100 EUR",
  });
  assert.deepEqual(busy, { status: "busy" });

  release();
  await first;
  const after = await application.handleTelegramText({
    chatId: 2,
    messageId: 4,
    senderUserId: 7,
    text: "Another course 100 EUR",
  });
  assert.deepEqual(after, { status: "failed", reason: "unavailable" });
  assert.equal(calls, 2);
});

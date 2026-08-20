import assert from "node:assert/strict";
import test from "node:test";

import { StripePaymentLinksApplication } from "../dist/application.js";

const deliveryReady = async () => undefined;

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
    },
  };
}

test("authorises the sender before starting durable work", async () => {
  let calls = 0;
  const temporal = {
    async submitTurn() {
      calls += 1;
    },
  };
  const application = new StripePaymentLinksApplication(
    configuration(),
    temporal,
  );

  assert.deepEqual(
    await application.handleTelegramText(
      {
        chatId: 1,
        messageId: 2,
        senderUserId: 8,
        text: "September bootcamp 1500 EUR",
      },
      deliveryReady,
    ),
    { status: "unauthorized" },
  );
  assert.equal(calls, 0);
});

test("rejects oversized text before starting durable work", async () => {
  let calls = 0;
  const temporal = {
    async submitTurn() {
      calls += 1;
    },
  };
  const application = new StripePaymentLinksApplication(
    configuration(),
    temporal,
  );

  const result = await application.handleTelegramText(
    {
      chatId: 1,
      messageId: 2,
      senderUserId: 7,
      text: "x".repeat(101),
    },
    deliveryReady,
  );
  assert.deepEqual(result, { status: "invalid_text" });
  assert.equal(calls, 0);
});

test("allows one active submission and releases admission on completion", async () => {
  let release;
  const pending = new Promise(resolve => {
    release = resolve;
  });
  let calls = 0;
  const temporal = {
    async submitTurn() {
      calls += 1;
      if (calls === 1) await pending;
    },
  };
  const application = new StripePaymentLinksApplication(
    configuration(),
    temporal,
  );
  const first = application.handleTelegramText(
    {
      chatId: 1,
      messageId: 2,
      senderUserId: 7,
      text: "September bootcamp 1500 EUR",
    },
    deliveryReady,
  );
  await Promise.resolve();
  const busy = await application.handleTelegramText(
    {
      chatId: 2,
      messageId: 3,
      senderUserId: 7,
      text: "Another course 100 EUR",
    },
    deliveryReady,
  );
  assert.deepEqual(busy, { status: "busy" });

  release();
  await first;
  const after = await application.handleTelegramText(
    {
      chatId: 2,
      messageId: 4,
      senderUserId: 7,
      text: "Another course 100 EUR",
    },
    deliveryReady,
  );
  assert.deepEqual(after, { status: "accepted" });
  assert.equal(calls, 2);
});

test("forwards draft coordination and progress to durable submission", async () => {
  const events = [];
  const temporal = {
    async submitTurn(_input, beforeDelivery, progress) {
      events.push("turn_ready");
      progress({ kind: "tool_started", toolName: "stripe_api_write" });
      await beforeDelivery();
      events.push("delivery_released");
    },
  };
  const application = new StripePaymentLinksApplication(
    configuration(),
    temporal,
  );

  assert.deepEqual(
    await application.handleTelegramText(
      {
        chatId: 1,
        messageId: 2,
        senderUserId: 7,
        text: "September bootcamp 1500 EUR",
      },
      async () => {
        events.push("draft_stopped");
      },
      progress => {
        events.push(`progress:${progress.toolName}`);
      },
    ),
    { status: "accepted" },
  );
  assert.deepEqual(events, [
    "turn_ready",
    "progress:stripe_api_write",
    "draft_stopped",
    "delivery_released",
  ]);
});

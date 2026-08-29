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
    mcp: { host: "127.0.0.1", port: 8798 },
    limits: {
      maxTextCharacters: 100,
      workflowIdleTimeoutMs: 1000,
    },
  };
}

test("forwards an employee MCP turn with caller-owned history", async () => {
  const calls = [];
  const temporal = {
    async executeMcpConversation(input) {
      calls.push(input);
      return { message: "Created https://buy.stripe.com/test", workedMs: 42 };
    },
  };
  const application = new StripePaymentLinksApplication(
    configuration(),
    temporal,
  );

  assert.deepEqual(
    await application.handleMcpConversation("entity-vlad", {
      requestId: "turn-2",
      question: "Make it $125 instead",
      conversation: [
        { role: "user", text: "Create a link for $100" },
        { role: "assistant", text: "What should it be called?" },
        { role: "user", text: "The Shawshank Redemption" },
      ],
    }),
    { status: "answered", message: "Created https://buy.stripe.com/test" },
  );
  assert.deepEqual(calls, [
    {
      clientId: "entity-vlad",
      requestId: "turn-2",
      question: "Make it $125 instead",
      conversation: [
        { role: "user", text: "Create a link for $100" },
        { role: "assistant", text: "What should it be called?" },
        { role: "user", text: "The Shawshank Redemption" },
      ],
    },
  ]);
});

test("rejects an oversized employee MCP turn before Temporal", async () => {
  let calls = 0;
  const temporal = {
    async executeMcpConversation() {
      calls += 1;
    },
  };
  const application = new StripePaymentLinksApplication(
    configuration(),
    temporal,
  );

  assert.deepEqual(
    await application.handleMcpConversation("entity-vlad", {
      requestId: "too-large",
      question: "x".repeat(101),
    }),
    { status: "invalid_text" },
  );
  assert.equal(calls, 0);
});

test("rejects absent and non-allowlisted senders before durable work", async () => {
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

  for (const senderUserId of [undefined, 8]) {
    assert.deepEqual(
      await application.handleTelegramText(
        {
          chatId: 1,
          messageId: 2,
          ...(senderUserId === undefined ? {} : { senderUserId }),
          text: "September bootcamp 1500 EUR",
        },
        deliveryReady,
      ),
      { status: "unauthorized" },
    );
  }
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

test("admits different chats concurrently and serialises each chat", async () => {
  let release;
  const pending = new Promise(resolve => {
    release = resolve;
  });
  const calls = [];
  const temporal = {
    async submitTurn(input) {
      calls.push(input.chatId);
      if (input.chatId === 1 && calls.length === 1) await pending;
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
  const concurrent = await application.handleTelegramText(
    {
      chatId: 2,
      messageId: 3,
      senderUserId: 7,
      text: "Another course 100 EUR",
    },
    deliveryReady,
  );
  assert.deepEqual(concurrent, { status: "accepted" });

  const busy = await application.handleTelegramText(
    {
      chatId: 1,
      messageId: 4,
      senderUserId: 7,
      text: "Change the first course to 1600 EUR",
    },
    deliveryReady,
  );
  assert.deepEqual(busy, { status: "busy" });

  release();
  assert.deepEqual(await first, { status: "accepted" });
  const after = await application.handleTelegramText(
    {
      chatId: 1,
      messageId: 5,
      senderUserId: 7,
      text: "Change the first course to 1600 EUR",
    },
    deliveryReady,
  );
  assert.deepEqual(after, { status: "accepted" });
  assert.deepEqual(calls, [1, 2, 1]);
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

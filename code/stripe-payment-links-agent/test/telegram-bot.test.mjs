import assert from "node:assert/strict";
import test from "node:test";

import { StripePaymentLinksApplication } from "../dist/application.js";
import { createStripePaymentLinksTelegramBot } from "../dist/telegram-bot.js";

const ACCESS_DENIED = "This bot is restricted to authorised team members.";

function configuration() {
  return {
    temporal: {
      address: "localhost:7233",
      namespace: "default",
      taskQueue: "stripe-payment-links-v1",
      rpcTimeoutMs: 1_000,
    },
    modelName: "codex",
    telegramBotToken: "test-token",
    allowedTelegramUserIds: new Set([7]),
    mcp: { host: "127.0.0.1", port: 8798 },
    limits: {
      maxTextCharacters: 100,
      workflowIdleTimeoutMs: 1_000,
    },
  };
}

function telegramTextUpdate(updateId, senderUserId) {
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: 0,
      chat: { id: 100, type: "private", first_name: "Requester" },
      ...(senderUserId === undefined
        ? {}
        : {
            from: {
              id: senderUserId,
              is_bot: false,
              first_name: "Requester",
            },
          }),
      text: "Create a Stripe payment link",
    },
  };
}

function createBotHarness(temporal) {
  const application = new StripePaymentLinksApplication(
    configuration(),
    temporal,
  );
  const bot = createStripePaymentLinksTelegramBot(
    "test-token",
    application,
    "codex",
  );
  bot.botInfo = {
    id: 999,
    is_bot: true,
    first_name: "Stripe Agent",
    username: "stripe_agent_test_bot",
    can_join_groups: true,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
  };
  const telegramCalls = [];
  bot.api.config.use(async (_previous, method, payload) => {
    telegramCalls.push({ method, payload });
    return { ok: true, result: true };
  });
  return { bot, telegramCalls };
}

test("denies unidentified and non-allowlisted senders before a thinking draft", async () => {
  let temporalCalls = 0;
  const { bot, telegramCalls } = createBotHarness({
    async submitTurn() {
      temporalCalls += 1;
    },
  });

  for (const [updateId, senderUserId] of [
    [1, undefined],
    [2, 8],
  ]) {
    await bot.handleUpdate(telegramTextUpdate(updateId, senderUserId));
    assert.deepEqual(
      telegramCalls.map(call => ({
        method: call.method,
        text: call.payload.text,
      })),
      [{ method: "sendMessage", text: ACCESS_DENIED }],
    );
    telegramCalls.length = 0;
  }
  assert.equal(temporalCalls, 0);
});

test("starts the thinking draft for an allowlisted sender", async () => {
  const events = [];
  const { bot, telegramCalls } = createBotHarness({
    async submitTurn(_input, beforeDelivery) {
      events.push("temporal_submitted");
      await beforeDelivery();
      events.push("delivery_released");
    },
  });
  bot.api.config.use(async (previous, method, payload, signal) => {
    if (method === "sendRichMessageDraft") events.push("draft_started");
    return await previous(method, payload, signal);
  });

  await bot.handleUpdate(telegramTextUpdate(3, 7));

  assert.deepEqual(events, [
    "draft_started",
    "temporal_submitted",
    "delivery_released",
  ]);
  assert.deepEqual(
    telegramCalls.map(call => call.method),
    ["sendRichMessageDraft"],
  );
});

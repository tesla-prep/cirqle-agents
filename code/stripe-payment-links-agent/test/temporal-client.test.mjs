import assert from "node:assert/strict";
import test from "node:test";

import { StripePaymentLinksTemporalClient } from "../dist/temporal/client.js";
import {
  STRIPE_AGENT_DELIVERY_READY_SIGNAL,
  STRIPE_AGENT_TURN_UPDATE,
} from "../dist/temporal/contracts.js";

const configuration = {
  temporal: {
    address: "localhost:7233",
    namespace: "default",
    taskQueue: "stripe-payment-links-v1",
    rpcTimeoutMs: 1_000,
  },
  modelName: "codex",
  telegramBotToken: "test-token",
  allowedTelegramUserIds: new Set([7]),
  limits: {
    maxTextCharacters: 100,
    maxConcurrentRuns: 1,
    workflowIdleTimeoutMs: 1_000,
  },
};

test("stops the draft before releasing durable Telegram delivery", async () => {
  let finishTurn;
  const turnFinished = new Promise(resolve => {
    finishTurn = resolve;
  });
  let resultRequested = false;
  const events = [];
  const client = {
    async withDeadline(_deadline, operation) {
      return await operation();
    },
    workflow: {
      async startUpdateWithStart(updateName, options) {
        assert.equal(updateName, STRIPE_AGENT_TURN_UPDATE);
        assert.equal(options.waitForStage, "ACCEPTED");
        return {
          async result() {
            resultRequested = true;
            await turnFinished;
            events.push("result_ready");
          },
        };
      },
      getHandle(workflowId) {
        assert.equal(workflowId, "stripe-agent:v1:telegram:1");
        return {
          async signal(signalName, messageId) {
            assert.equal(
              signalName,
              STRIPE_AGENT_DELIVERY_READY_SIGNAL,
            );
            assert.equal(messageId, 2);
            events.push("delivery_released");
          },
        };
      },
    },
  };
  const temporal = new StripePaymentLinksTemporalClient(
    client,
    configuration,
  );

  let submissionFinished = false;
  const submission = temporal
    .submitTurn({
      chatId: 1,
      messageId: 2,
      senderUserId: 7,
      text: "September bootcamp 1500 EUR",
    }, async () => {
      events.push("draft_stopped");
    })
    .then(() => {
      submissionFinished = true;
    });
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(resultRequested, true);
  assert.equal(submissionFinished, false);
  assert.deepEqual(events, []);

  finishTurn();
  await submission;
  assert.equal(submissionFinished, true);
  assert.deepEqual(events, [
    "result_ready",
    "draft_stopped",
    "delivery_released",
  ]);
});

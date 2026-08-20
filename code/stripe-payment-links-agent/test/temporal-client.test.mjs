import assert from "node:assert/strict";
import test from "node:test";

import { StripePaymentLinksTemporalClient } from "../dist/temporal/client.js";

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

test("waits for the durable turn to finish after Temporal accepts it", async () => {
  let finishTurn;
  const turnFinished = new Promise(resolve => {
    finishTurn = resolve;
  });
  let resultRequested = false;
  const client = {
    async withDeadline(_deadline, operation) {
      return await operation();
    },
    workflow: {
      async startUpdateWithStart(_updateName, options) {
        assert.equal(options.waitForStage, "ACCEPTED");
        return {
          async result() {
            resultRequested = true;
            await turnFinished;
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
    })
    .then(() => {
      submissionFinished = true;
    });
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(resultRequested, true);
  assert.equal(submissionFinished, false);

  finishTurn();
  await submission;
  assert.equal(submissionFinished, true);
});

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { WorkflowExecutionAlreadyStartedError } from "@temporalio/client";

import { StripePaymentLinksTemporalClient } from "../dist/temporal/client.js";
import {
  STRIPE_AGENT_DELIVERY_READY_SIGNAL,
  STRIPE_AGENT_MCP_WORKFLOW_NAME,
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
  mcp: { host: "127.0.0.1", port: 8798 },
  limits: {
    maxTextCharacters: 100,
    workflowIdleTimeoutMs: 1_000,
  },
};

const mcpInput = {
  clientId: "entity-vlad",
  requestId: "request-42",
  question: "Create The Shawshank Redemption for 100 dollars",
  conversation: [],
};
const expectedMcpWorkflowId = `stripe-agent:v1:mcp:${createHash("sha256")
  .update(mcpInput.clientId)
  .update("\0")
  .update(mcpInput.requestId)
  .digest("hex")}`;

test("starts one durable workflow for an employee MCP turn", async () => {
  const starts = [];
  const client = {
    async withDeadline(_deadline, operation) {
      return await operation();
    },
    workflow: {
      async start(workflowName, options) {
        starts.push({ workflowName, options });
        return {
          async result() {
            return { message: "Created", workedMs: 10 };
          },
        };
      },
    },
  };
  const temporal = new StripePaymentLinksTemporalClient(client, configuration);

  assert.deepEqual(
    await temporal.executeMcpConversation(mcpInput),
    { message: "Created", workedMs: 10 },
  );
  assert.equal(starts.length, 1);
  assert.equal(starts[0].workflowName, STRIPE_AGENT_MCP_WORKFLOW_NAME);
  assert.equal(starts[0].options.workflowId, expectedMcpWorkflowId);
  assert.deepEqual(starts[0].options.args, [mcpInput]);
  assert.deepEqual(starts[0].options.memo, {
    runtime: "stripe-agent",
    source: "mcp",
  });
});

test("replays an existing MCP workflow for a repeated request id", async () => {
  let replayedWorkflowId;
  const client = {
    async withDeadline(_deadline, operation) {
      return await operation();
    },
    workflow: {
      async start() {
        throw new WorkflowExecutionAlreadyStartedError(
          "already exists",
          expectedMcpWorkflowId,
          STRIPE_AGENT_MCP_WORKFLOW_NAME,
        );
      },
      getHandle(workflowId) {
        replayedWorkflowId = workflowId;
        return {
          async result() {
            return { message: "Original result", workedMs: 10 };
          },
        };
      },
    },
  };
  const temporal = new StripePaymentLinksTemporalClient(client, configuration);

  assert.deepEqual(
    await temporal.executeMcpConversation(mcpInput),
    { message: "Original result", workedMs: 10 },
  );
  assert.equal(replayedWorkflowId, expectedMcpWorkflowId);
});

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

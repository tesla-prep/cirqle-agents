import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { WorkflowExecutionAlreadyStartedError } from "@temporalio/client";

import { InvoiceTemporalClient } from "../dist/invoice/workflow-client.js";

test("uses one opaque Temporal update ID when an MCP request is replayed", async () => {
  const updates = [];
  const requestId = "sensitive-caller-request-id";
  const digest = createHash("sha256")
    .update("entity-andrey")
    .update("\u0000")
    .update(requestId)
    .digest("hex");
  const workflowId = `invoice-agent:v2:mcp:${digest}`;
  const client = {
    async withDeadline(_deadline, operation) {
      return await operation();
    },
    workflow: {
      async startUpdateWithStart(name, options) {
        updates.push({ name, options });
        if (updates.length === 2) {
          throw new WorkflowExecutionAlreadyStartedError(
            "already completed",
            workflowId,
            "invoiceWorkflow",
          );
        }
        return {
          async result() {
            return { message: "Created", workedMs: 4, outcome: "completed" };
          },
        };
      },
      getHandle(workflowId) {
        assert.equal(workflowId, `invoice-agent:v2:mcp:${digest}`);
        return {
          getUpdateHandle(updateId) {
            assert.equal(updateId, updates[0].options.updateId);
            return {
              async result() {
                return {
                  message: "Created",
                  workedMs: 4,
                  outcome: "completed",
                };
              },
            };
          },
        };
      },
    },
  };
  const temporal = new InvoiceTemporalClient(client, {
    invoiceTaskQueue: "invoice-v1",
    rpcTimeoutMs: 1_000,
  });
  const workflowInput = {
    channel: "mcp",
    actorId: "entity-andrey",
    requestId,
    idleTimeoutMs: 60_000,
  };
  const turn = {
    channel: "mcp",
    actorId: "entity-andrey",
    requestId,
    text: "Use Wise",
    conversation: [],
  };

  const first = await temporal.submitMcpTurn(workflowInput, turn);
  const replay = await temporal.submitMcpTurn(workflowInput, turn);

  assert.equal(updates.length, 2);
  assert.equal(updates[0].options.updateId, updates[1].options.updateId);
  assert.equal(updates[0].options.updateId, `${workflowId}:turn`);
  assert.equal(
    updates[0].options.updateId.includes("sensitive-caller-request-id"),
    false,
  );
  assert.deepEqual(replay, first);
});

import assert from "node:assert/strict";
import test from "node:test";

import { WorkflowExecutionAlreadyStartedError } from "@temporalio/client";

import { InvoiceTemporalClient } from "../dist/invoice/workflow-client.js";

test("uses one opaque Temporal update ID when an MCP request is replayed", async () => {
  const updates = [];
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
            "invoice:run-1",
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
        assert.equal(workflowId, "invoice:run-1");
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
    runId: "run-1",
    snapshotId: "snapshot-1",
    inputRevisionId: "revision-1",
    idleTimeoutMs: 60_000,
  };
  const turn = {
    channel: "mcp",
    actorId: "entity-andrey",
    requestId: "sensitive-caller-request-id",
    text: "Use Wise",
    conversation: [],
  };

  const first = await temporal.submitMcpTurn(workflowInput, turn);
  const replay = await temporal.submitMcpTurn(workflowInput, turn);

  assert.equal(updates.length, 2);
  assert.equal(updates[0].options.updateId, updates[1].options.updateId);
  assert.match(updates[0].options.updateId, /^invoice:mcp:[a-f0-9]{64}$/);
  assert.equal(
    updates[0].options.updateId.includes("sensitive-caller-request-id"),
    false,
  );
  assert.deepEqual(replay, first);
});

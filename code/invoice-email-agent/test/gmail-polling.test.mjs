import assert from "node:assert/strict";
import test from "node:test";

import { WorkflowExecutionAlreadyStartedError } from "@temporalio/client";
import { WorkflowIdConflictPolicy, WorkflowIdReusePolicy } from "@temporalio/common";

import { createInvoiceEmailRoutes } from "../dist/routes.js";
import { InvoiceEmailTemporalClient } from "../dist/temporal/client.js";
import { createIntakeActivities } from "../dist/temporal/intake-activities.js";

function configuration(mode = "poll", enabled = true) {
  return {
    gmail: { mailboxAddress: "invoices@example.com", intake: { mode } },
    features: { ingress: enabled },
    temporal: { rpcTimeoutMs: 1000, taskQueue: "invoice-email" },
    callback: { publicUrl: "https://jeff.example.com/status" },
  };
}

test("polls use a stable mailbox workflow and tolerate an already active scan", async () => {
  const starts = [];
  let fail;
  const client = {
    withDeadline: async (_deadline, fn) => fn(),
    workflow: { start: async (type, options) => { starts.push({ type, options }); if (fail) throw fail; } },
  };
  await new InvoiceEmailTemporalClient(client, configuration()).startGmailPoll();
  fail = new WorkflowExecutionAlreadyStartedError("Already running", starts[0].options.workflowId, starts[0].type);
  await new InvoiceEmailTemporalClient(client, configuration()).startGmailPoll();
  assert.equal(starts[0].options.workflowId, starts[1].options.workflowId);
  assert.equal(starts[0].type, "gmailNotificationWorkflow");
  assert.deepEqual(starts[0].options.args, []);
  assert.equal(starts[0].options.workflowIdConflictPolicy, WorkflowIdConflictPolicy.FAIL);
  assert.equal(starts[0].options.workflowIdReusePolicy, WorkflowIdReusePolicy.ALLOW_DUPLICATE);
  assert.ok(!starts[0].options.workflowId.includes("invoices@example.com"));
  fail = new Error("Temporal unavailable");
  await assert.rejects(new InvoiceEmailTemporalClient(client, configuration()).startGmailPoll(), /Temporal unavailable/);
});

test("disabled intake and push mode never schedule mailbox polling", async () => {
  const client = { withDeadline: async () => assert.fail("Unexpected workflow start") };
  await new InvoiceEmailTemporalClient(client, configuration("poll", false)).startGmailPoll();
  await new InvoiceEmailTemporalClient(client, configuration("push")).startGmailPoll();
});

test("polling closes the push ingress even if intake is enabled", async () => {
  const runtime = {
    configuration: configuration(),
    temporalCommands: { startGmailNotification: async () => assert.fail("Unexpected push workflow") },
    gmailPush: { verify: async () => assert.fail("Unexpected Pub/Sub verification") },
  };
  let status;
  const response = { writeHead: code => { status = code; return response; }, end: () => {} };
  const handled = await createInvoiceEmailRoutes(runtime)({ method: "POST", url: "/v1/gmail/notifications" }, response);
  assert.equal(handled, true);
  assert.equal(status, 503);
});

test("a poll reuses Gmail discovery and skips invoices already submitted", async () => {
  let classifications = 0;
  const activities = createIntakeActivities({
    configuration: configuration(),
    gmail: {
      listRecentMessageIds: async () => ["message"],
      loadMessage: async () => ({ messageId: "message", threadId: "thread" }),
    },
    gbrain: {
      findPrivateObject: async () => null,
      listPaymentRequests: async () => [{ requestId: "request", state: "awaiting_finance", submissionId: "submission" }],
      getPaymentRequestRevision: async () => ({ data: { sourceMessageReference: "message", batchSize: 1 } }),
    },
    classifier: { classify: async () => { classifications += 1; assert.fail("Previously submitted invoice classified again"); } },
  });
  assert.deepEqual(await activities.discoverGmailMessages(), ["message"]);
  assert.deepEqual(await activities.prepareGmailMessage("message"), { kind: "ignored" });
  assert.equal(classifications, 0);
});

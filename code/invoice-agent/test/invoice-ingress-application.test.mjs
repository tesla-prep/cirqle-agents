import assert from "node:assert/strict";
import test from "node:test";

import { InvoiceIngressApplication } from "../dist/invoice-ingress-application.js";

const configuration = {
  telegramBotToken: "1:test",
  allowedTelegramUserIds: new Set([7]),
  temporal: {
    address: "localhost:7233",
    namespace: "default",
    invoiceTaskQueue: "invoice-v1",
    rpcTimeoutMs: 1_000,
  },
  invoiceApi: {
    baseUrl: "http://localhost:3000/",
    clientId: "test",
    clientSecret: "test",
    scope: "invoice",
    timeoutMs: 1_000,
  },
  gbrainModelName: "codex",
  mcp: { host: "127.0.0.1", port: 8790 },
  limits: {
    maxTextCharacters: 20_000,
    maxMediaBytes: 10_000_000,
    workflowIdleTimeoutMs: 60_000,
    maxMcpAttachmentBytes: 256 * 1024,
  },
};

const message = {
  source: "telegram",
  updateId: 11,
  chatId: 22,
  messageId: 33,
  sentAt: 1_777_777,
  senderTelegramUserId: 7,
  content: { kind: "text", text: "It's mentioned in the invoice" },
};

test("an open conversational run forwards the whole reply without field binding", async () => {
  const submitted = [];
  let deliveryReleased = false;
  const invoiceApi = {
    async findOpenInvoiceRun() {
      return {
        status: "open",
        state: "analyzing",
        runId: "run-1",
        snapshotId: "snapshot-1",
        inputRevisionId: "revision-1",
      };
    },
  };
  const temporal = {
    async submitTurn(workflowInput, turn, beforeDelivery) {
      submitted.push({ workflowInput, turn });
      await beforeDelivery();
      return {
        message: "Which bank should hold the draft?",
        workedMs: 5,
        outcome: "active",
      };
    },
  };
  const application = new InvoiceIngressApplication(
    configuration,
    invoiceApi,
    temporal,
  );

  const result = await application.handle(message, async () => {
    deliveryReleased = true;
  });

  assert.deepEqual(result, { kind: "accepted", silent: true });
  assert.equal(deliveryReleased, true);
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].turn.text, "It's mentioned in the invoice");
  assert.equal(submitted[0].workflowInput.runId, "run-1");
});

test("a new text message starts the same agent without a front-door classifier", async () => {
  const submitted = [];
  const invoiceApi = {
    async findOpenInvoiceRun() {
      return { status: "none" };
    },
    async createTextSource(_identity, text) {
      assert.equal(text, "Create this invoice in Wise");
      return {
        status: "created",
        runId: "run-2",
        snapshotId: "snapshot-2",
        inputRevisionId: "revision-2",
      };
    },
  };
  const temporal = {
    async submitTurn(workflowInput, turn, beforeDelivery) {
      submitted.push({ workflowInput, turn });
      await beforeDelivery();
      return { message: "Working on it.", workedMs: 5, outcome: "active" };
    },
  };
  const application = new InvoiceIngressApplication(
    configuration,
    invoiceApi,
    temporal,
  );

  const result = await application.handle({
    ...message,
    content: { kind: "text", text: "Create this invoice in Wise" },
  });

  assert.deepEqual(result, { kind: "accepted", silent: true });
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].turn.text, "Create this invoice in Wise");
});

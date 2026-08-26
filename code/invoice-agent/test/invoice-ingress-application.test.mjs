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

test("free-form text goes straight to the conversation without opening a source", async () => {
  const submitted = [];
  let deliveryReleased = false;
  const invoiceApi = {
    async findOpenInvoiceRun() {
      throw new Error("plain text must not query invoice runs");
    },
    async createTextSource() {
      throw new Error("plain text must not open an invoice source");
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
  assert.deepEqual(submitted[0].workflowInput, {
    channel: "telegram",
    chatId: 22,
    idleTimeoutMs: 60_000,
  });
  assert.deepEqual(submitted[0].turn, {
    channel: "telegram",
    updateId: 11,
    chatId: 22,
    messageId: 33,
    senderUserId: 7,
    sentAt: 1_777_777,
    text: "It's mentioned in the invoice",
  });
});

test("a greeting starts the same agent without becoming a potential invoice", async () => {
  const submitted = [];
  const invoiceApi = {
    async findOpenInvoiceRun() {
      throw new Error("a greeting must not query invoice runs");
    },
    async createTextSource() {
      throw new Error("a greeting must not open an invoice source");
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
    content: { kind: "text", text: "Hello, what can you do?" },
  });

  assert.deepEqual(result, { kind: "accepted", silent: true });
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].turn.text, "Hello, what can you do?");
  assert.equal(submitted[0].turn.invoiceReference, undefined);
});

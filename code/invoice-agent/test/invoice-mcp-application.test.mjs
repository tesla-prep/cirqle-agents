import assert from "node:assert/strict";
import test from "node:test";

import { InvoiceMcpApplication } from "../dist/invoice-mcp-application.js";

const configuration = {
  limits: {
    maxTextCharacters: 20_000,
    maxMcpAttachmentBytes: 256 * 1024,
    workflowIdleTimeoutMs: 60_000,
  },
};

test("stores an MCP attachment and submits caller-owned history to the canonical workflow", async () => {
  const sourceCalls = [];
  const temporalCalls = [];
  const invoiceApi = {
    async findOpenInvoiceRun(options) {
      assert.deepEqual(options, { channel: "mcp", actorId: "entity-andrey" });
      return { status: "none" };
    },
    async createAttachmentSource(identity, attachment, supplementalText) {
      sourceCalls.push({ identity, attachment, supplementalText });
      return {
        status: "created",
        runId: "run-1",
        snapshotId: "snapshot-1",
        inputRevisionId: "revision-1",
      };
    },
  };
  const temporal = {
    async submitMcpTurn(workflowInput, turn) {
      temporalCalls.push({ workflowInput, turn });
      return {
        message: "What is the recipient account?",
        workedMs: 10,
        outcome: "active",
      };
    },
  };
  const application = new InvoiceMcpApplication(
    configuration,
    invoiceApi,
    temporal,
  );

  const result = await application.handleMcpConversation("entity-andrey", {
    requestId: "request-1",
    question: "Analyze the attached invoice",
    conversation: [{ role: "assistant", text: "Send the invoice" }],
    attachment: {
      mediaType: "application/pdf",
      contentBase64: "JVBERg==",
    },
  });

  assert.deepEqual(result, {
    status: "answered",
    message: "What is the recipient account?",
    outcome: "active",
  });
  assert.deepEqual(sourceCalls[0].identity, {
    channel: "mcp",
    actorId: "entity-andrey",
    requestId: "request-1",
  });
  assert.equal(sourceCalls[0].attachment.mediaType, "application/pdf");
  assert.deepEqual(sourceCalls[0].attachment.bytes, Buffer.from("%PDF"));
  assert.equal(sourceCalls[0].supplementalText, "Analyze the attached invoice");
  assert.deepEqual(temporalCalls[0].workflowInput, {
    channel: "mcp",
    actorId: "entity-andrey",
    requestId: "request-1",
    idleTimeoutMs: 60_000,
  });
  assert.deepEqual(temporalCalls[0].turn, {
    channel: "mcp",
    actorId: "entity-andrey",
    requestId: "request-1",
    text: "Analyze the attached invoice",
    conversation: [{ role: "assistant", text: "Send the invoice" }],
    invoiceReference: {
      runId: "run-1",
      snapshotId: "snapshot-1",
      inputRevisionId: "revision-1",
    },
  });
});

test("an ordinary MCP message does not create an invoice source", async () => {
  const temporalCalls = [];
  const application = new InvoiceMcpApplication(
    configuration,
    {
      async findOpenInvoiceRun() { return { status: "none" }; },
      async createTextSource() {
        throw new Error("ordinary text must not open an invoice source");
      },
    },
    {
      async submitMcpTurn(workflowInput, turn) {
        temporalCalls.push({ workflowInput, turn });
        return { message: "Hello!", workedMs: 1, outcome: "active" };
      },
    },
  );

  const result = await application.handleMcpConversation("entity-andrey", {
    requestId: "request-greeting",
    question: "Hello, what can you do?",
  });

  assert.equal(result.status, "answered");
  assert.deepEqual(temporalCalls[0].workflowInput, {
    channel: "mcp",
    actorId: "entity-andrey",
    requestId: "request-greeting",
    idleTimeoutMs: 60_000,
  });
  assert.equal(temporalCalls[0].turn.invoiceReference, undefined);
});

test("routes a free-form follow-up to the open run without creating a new source", async () => {
  let sourceCreated = false;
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
    async createTextSource() {
      sourceCreated = true;
    },
  };
  const temporal = {
    async submitMcpTurn(_workflowInput, turn) {
      assert.equal(turn.text, "The IBAN is printed under payment details");
      assert.deepEqual(turn.conversation, [
        { role: "assistant", text: "What is the recipient IBAN?" },
      ]);
      return { message: "Found it.", workedMs: 7, outcome: "completed" };
    },
  };
  const application = new InvoiceMcpApplication(
    configuration,
    invoiceApi,
    temporal,
  );

  const result = await application.handleMcpConversation("entity-andrey", {
    requestId: "request-2",
    question: "The IBAN is printed under payment details",
    conversation: [
      { role: "assistant", text: "What is the recipient IBAN?" },
    ],
  });

  assert.equal(sourceCreated, false);
  assert.deepEqual(result, {
    status: "answered",
    message: "Found it.",
    outcome: "completed",
  });
});

test("a new MCP attachment supersedes an earlier source awaiting information", async () => {
  const sourceCalls = [];
  const temporalCalls = [];
  const invoiceApi = {
    async findOpenInvoiceRun() {
      return {
        status: "open",
        state: "analyzing",
        runId: "run-old",
        snapshotId: "snapshot-old",
        inputRevisionId: "revision-old",
      };
    },
    async createAttachmentSource(identity, attachment, supplementalText) {
      sourceCalls.push({ identity, attachment, supplementalText });
      return {
        status: "created",
        runId: "run-new",
        snapshotId: "snapshot-new",
        inputRevisionId: "revision-new",
      };
    },
  };
  const temporal = {
    async submitMcpTurn(_workflowInput, turn) {
      temporalCalls.push(turn);
      return {
        message: "I'll use the new invoice.",
        workedMs: 4,
        outcome: "active",
      };
    },
  };
  const application = new InvoiceMcpApplication(
    configuration,
    invoiceApi,
    temporal,
  );

  const result = await application.handleMcpConversation("entity-andrey", {
    requestId: "request-new-invoice",
    question: "Use this invoice instead",
    attachment: {
      mediaType: "application/pdf",
      contentBase64: "JVBERg==",
    },
  });

  assert.equal(result.status, "answered");
  assert.equal(sourceCalls.length, 1);
  assert.deepEqual(temporalCalls[0].invoiceReference, {
    runId: "run-new",
    snapshotId: "snapshot-new",
    inputRevisionId: "revision-new",
  });
});

test("rejects an attachment above the MCP context limit before starting a workflow", async () => {
  let temporalStarted = false;
  const application = new InvoiceMcpApplication(
    { limits: { ...configuration.limits, maxMcpAttachmentBytes: 2 } },
    {
      async findOpenInvoiceRun() { return { status: "none" }; },
      async createAttachmentSource() { throw new Error("must not create"); },
    },
    {
      async submitMcpTurn() { temporalStarted = true; },
    },
  );

  const result = await application.handleMcpConversation("entity-andrey", {
    requestId: "request-3",
    question: "Analyze it",
    attachment: {
      mediaType: "application/pdf",
      contentBase64: "JVBERg==",
    },
  });

  assert.deepEqual(result, { status: "invalid_input" });
  assert.equal(temporalStarted, false);
});

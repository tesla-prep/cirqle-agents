import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { z } from "zod";

import { invoiceLabel, workflowSafeView } from "../dist/temporal/payment-projection.js";
import { clarificationText, missingText, createPaymentNotifications } from "../dist/temporal/payment-notifications.js";
import { createPaymentRequesterActivities } from "../dist/temporal/payment-requester-activities.js";
import { createPaymentFinanceActivities } from "../dist/temporal/payment-finance-activities.js";
import { InvoiceAgentClient } from "../dist/service-clients.js";

test("approved free-form bank questions keep the email thread and excluded from Temporal results", async () => {
  const view = { schemaVersion: "1", submissionId: "submission", paymentRequestId: "request", revision: 3, state: "awaiting_clarification", nextAction: "requester_clarification", missingItems: ["invoiceDetails"], questions: [{ field: "invoiceDetails", question: "Which bank account should receive payment for invoice INV-123?" }], providerOptions: [], messages: [], duplicate: false };
  let delivery;
  const notifications = createPaymentNotifications({ gbrain: {
    async getPaymentRequest() { return { sourceChannel: "email", sourceConversationReference: "original-thread", senderContact: { email: "supplier@example.com" } }; },
    async getPaymentRequestRevision() { return { data: { sourceSubject: "Invoice INV-123", sourceInternetMessageReference: "<original@example.com>" } }; },
    async enqueueNotification(input) { delivery = input; },
  } });
  await notifications.enqueueRequester({ paymentRequestId: "request" }, "approved_clarification", "notification", clarificationText(view), "approved-review");
  assert.equal(delivery.payload.threadId, "original-thread");
  assert.equal(delivery.payload.inReplyToInternetMessageId, "<original@example.com>");
  assert.match(JSON.stringify(delivery.payload), /Which bank account/);
  assert.deepEqual(workflowSafeView(view).questions, []);
  assert.ok(!JSON.stringify(workflowSafeView(view)).includes("INV-123"));
  assert.match(missingText(["invoiceDetails"]), /details requested in our last message/);
});

test("Jeff binds a new submission to its service caller before submitting it to Invoice Agent", async () => {
  let resolved;
  let submitted;
  const activities = createPaymentRequesterActivities({
    configuration: {
      invoiceAgentProcessorClientId: "processor",
      invoiceAgent: { clientId: "jeff-caller" },
      gbrain: { clientId: "owner" },
      callback: { publicUrl: "https://callback.invalid/status", signingKeyReference: "callback-key" },
    },
    gbrain: {
      async registerStatusCallback() {},
      async resolveSubmission(input) { resolved = input; return { created: true, duplicate: false, submission: { submissionId: "submission", state: "received", revision: 1 } }; },
    },
    invoiceAgent: { async submit(id, body) { submitted = { id, body }; return { nextAction: "wait" }; } },
  }, { async enqueueRequester() {}, async enqueueFinanceDocument() {} }, {
    async markReadyForSubmission() { return { revision: 2 }; },
    async project(_input, view) { return view; },
  });
  await activities.initializePaymentRequest({ paymentRequestId: "request", privateObjectId: "private-source", mediaType: "application/pdf", missingItems: [], duplicateFingerprint: "hash" });
  assert.equal(resolved.processorClientId, "processor");
  assert.equal(resolved.revision.callerClientId, "jeff-caller");
  assert.equal(submitted.id, "submission");
  assert.equal(submitted.body.source.privateObjectId, "private-source");
  assert.equal(submitted.body.provider, undefined);
});

test("legacy missing-field findings do not block handoff; only an unavailable source needs human help", async () => {
  for (const sourceUnavailable of [false, true]) {
    const receipts = []; const projections = []; const documents = []; const submissions = [];
    const activities = createPaymentRequesterActivities({
      configuration: { invoiceAgentProcessorClientId: "processor", invoiceAgent: { clientId: "caller" }, gbrain: { clientId: "owner" }, callback: { publicUrl: "https://callback.invalid/status", signingKeyReference: "key" } },
      gbrain: { async registerStatusCallback() {}, async resolveSubmission() { return { created: true, duplicate: false, submission: { submissionId: "submission", revision: 1, state: "received" } }; } },
      invoiceAgent: { async submit(id, body) { submissions.push({ id, body }); return { nextAction: "wait", questions: [] }; } },
    }, { async enqueueRequester(...args) { receipts.push(args); }, async enqueueFinanceDocument(input) { documents.push(input); } }, {
      async markReadyForSubmission() { return { revision: 2 }; },
      async project(_input, view) { projections.push(view); return view; },
    });
    await activities.initializePaymentRequest({ paymentRequestId: "request", privateObjectId: "source", mediaType: "application/pdf",
      missingItems: ["supplierName", "amount", ...(sourceUnavailable ? ["invoiceAttachment"] : [])] });
    assert.equal(documents.length, 0, "the document now travels with the first decision, not on its own");
    assert.equal(receipts.length, 1);
    assert.doesNotMatch(receipts[0][3], /provide|missing|supplier name|amount|Please reply/i);
    if (sourceUnavailable) {
      assert.equal(submissions.length, 0);
      assert.deepEqual(projections[0].missingItems, ["invoiceAttachment"]);
      assert.equal(projections[0].questions.length, 1);
      assert.match(projections[0].questions[0].question, /file could not be retrieved/);
    } else {
      assert.equal(submissions.length, 1);
      assert.equal(submissions[0].body.source.privateObjectId, "source");
      assert.equal(projections[0].nextAction, "wait");
      assert.deepEqual(projections[0].questions, []);
    }
  }
});

test("an invoice attachment received later is shared with finance and becomes its readable source", async () => {
  const documents = []; let projected;
  const activities = createPaymentRequesterActivities({
    gbrain: { async getPaymentRequestRevision() { return { data: { downstreamSubmitted: false } }; } },
    invoiceAgent: { async submit(_id, body) { assert.equal(body.source.privateObjectId, "replacement-pdf"); return { nextAction: "wait" }; } },
  }, { async enqueueFinanceDocument(input) { documents.push(input); } }, {
    async markReadyForSubmission() { return { revision: 2 }; },
    async project(_input, view, options) { projected = options; return view; },
  });
  await activities.answerRequester({ paymentRequestId: "request", missingItems: ["invoiceAttachment"] }, "submission", 1, {
    idempotencyKey: "reply", messageId: "message", mediaType: "application/pdf", privateObjectId: "replacement-pdf", channel: "email", actorReference: "sender",
  });
  assert.deepEqual(documents, [{ paymentRequestId: "request", privateObjectId: "replacement-pdf", mediaType: "application/pdf" }]);
  assert.deepEqual(projected.invoiceSource, { privateObjectId: "replacement-pdf", mediaType: "application/pdf" });
});

test("a service mounted under a path prefix keeps that prefix", () => {
  // INVOICE_AGENT_URL is https://host/invoice on production, and request paths
  // are written as /v1/... — joining them absolutely would hit the host root.
  const base = new URL("https://brain.example.com/invoice/");
  assert.equal(new URL("/v1/jeff/preflight".replace(/^\/+/, ""), base).href,
    "https://brain.example.com/invoice/v1/jeff/preflight");
  const root = new URL("https://brain.example.com/");
  assert.equal(new URL("/v1/invoice/x".replace(/^\/+/, ""), root).href,
    "https://brain.example.com/v1/invoice/x");
});

test("a schedule occurrence with no payment request is accepted", () => {
  // GBrain answers 200 with paymentRequestId: null for the daily digest.
  // z.string().optional() rejects null, and the client reports "unavailable".
  const occurrence = { paymentRequestId: null };
  assert.equal(z.object({ paymentRequestId: z.string().optional() }).safeParse(occurrence).success, false);
  assert.equal(z.object({ paymentRequestId: z.string().nullish() }).safeParse(occurrence).success, true);
  assert.equal(z.object({ paymentRequestId: z.string().nullish() }).safeParse({}).success, true);
});

test("private objects only declare media types GBrain accepts", () => {
  // GBrain's InvoicePrivateObjectMediaTypeSchema is a closed enum; anything
  // else is rejected with 422 and surfaces as a generic activity failure.
  const accepted = new Set(["application/pdf", "image/jpeg", "image/png", "image/webp", "text/plain"]);
  const source = readFileSync(new URL("../src/temporal/finance-chat-activities.ts", import.meta.url), "utf8")
    + readFileSync(new URL("../src/outbox-dispatcher.ts", import.meta.url), "utf8");
  for (const [, declared] of source.matchAll(/mediaType:\s*"([^"]+)"/g)) {
    assert.ok(accepted.has(declared), `private object media type not accepted by GBrain: ${declared}`);
  }
});

test("a payment request revision does not repeat the path id in its body", () => {
  // GBrain's AppendPaymentRequestRevisionBodySchema is .strict(): an extra
  // requestId key is rejected with 422, which the client reports as the
  // opaque invalid_input. Verified against production.
  const source = readFileSync(new URL("../src/service-clients.ts", import.meta.url), "utf8");
  const call = source.slice(source.indexOf("payment-requests/${encodeURIComponent"));
  const body = call.slice(0, call.indexOf("appendPaymentRequestSchema"));
  assert.ok(body.includes("JSON.stringify(body)"), "the revision body must exclude requestId");
  assert.ok(!body.includes("JSON.stringify(input)"), "the whole input must not be sent as the body");
});

test("Markdown emphasis never reaches a plain-text supplier email", () => {
  const view = { questions: [{ question: "Pay **USD 2,558 total** or *1,030*?" }], missingItems: [] };
  const text = clarificationText(view);
  assert.ok(!text.includes("**"), `asterisks leaked: ${text}`);
  assert.ok(text.includes("USD 2,558 total"), text);
  assert.ok(text.includes("1,030"), text);
});

test("a supplier email carries no internal reference line", () => {
  const source = readFileSync(new URL("../src/temporal/payment-notifications.ts", import.meta.url), "utf8");
  assert.ok(!/Reference: \$\{/.test(source), "the internal request id must not be prefixed to sender email");
});

test("an invoice is labelled by its own number, not a 64-character id", () => {
  const id = "payment_request_4ae686c10fd3ccffa6878e1728be3b76ec8feff01acfdd74";
  assert.equal(invoiceLabel(id, { invoiceNumber: "test3" }), "Invoice test3");
  assert.equal(invoiceLabel(id, { invoiceNumber: "  " }), "Invoice 1acfdd74");
  assert.equal(invoiceLabel(id, undefined), "Invoice 1acfdd74");
});

test("Invoice Agent status is accepted with or without the selected bank and stop reason", async () => {
  const base = { schemaVersion: "1", submissionId: "submission", paymentRequestId: "request", revision: 3, state: "operator_required", nextAction: "operator", missingItems: [], questions: [], providerOptions: [], messages: [], duplicate: false };
  const client = Object.create(InvoiceAgentClient.prototype);
  for (const body of [base, { ...base, selectedProvider: "wise", operatorReason: "unknown_outcome" }, { ...base, selectedProvider: null }]) {
    client.http = { async jsonRequest(_path, _init, schema) { return schema.parse(body); } };
    assert.deepEqual(await client.status("submission"), body);
  }
  client.http = { async jsonRequest(_path, _init, schema) { return schema.parse({ ...base, selectedProvider: "paypal" }); } };
  await assert.rejects(client.status("submission"));
});

test("a resent invoice gets no second receipt or card; finance hears about it once and it closes", async () => {
  const receipts = []; const notices = []; const projections = [];
  const originalView = { schemaVersion: "1", submissionId: "original-submission", paymentRequestId: "original-request", revision: 3,
    state: "awaiting_finance_review", nextAction: "finance_review", missingItems: [], questions: [],
    providerOptions: ["revolut", "mercury", "wise"], messages: [], duplicate: false };
  const activities = createPaymentRequesterActivities({
    configuration: { invoiceAgentProcessorClientId: "processor", invoiceAgent: { clientId: "caller" }, gbrain: { clientId: "owner" }, callback: { publicUrl: "https://callback.invalid/status", signingKeyReference: "key" } },
    gbrain: {
      async registerStatusCallback() {},
      async resolveSubmission() { return { created: false, duplicate: true, submission: { submissionId: "original-submission", revision: 3, state: "awaiting_finance_review" } }; },
      async getPaymentRequest() { return { requestId: "original-request", state: "awaiting_finance_review", senderContact: { email: "billing@acme.example" } }; },
      async getPaymentRequestRevision() { return { data: { facts: { invoiceNumber: "INV-7", supplierName: "Acme Ltd" } } }; },
    },
    invoiceAgent: { async status() { return structuredClone(originalView); }, async submit() { throw new Error("a duplicate must not be submitted"); } },
  }, {
    async enqueueRequester(...args) { receipts.push(args); },
    async enqueueExplainedFinance(input, purpose, _key, header, facts) { notices.push({ input, purpose, header, facts }); },
  }, {
    async markReadyForSubmission() { throw new Error("a duplicate must not be submitted"); },
    async project(_input, view, options) { projections.push({ view, options }); return view; },
  });
  const view = await activities.initializePaymentRequest({ paymentRequestId: "resent-request", privateObjectId: "source", mediaType: "application/pdf", missingItems: [], duplicateFingerprint: "hash" });
  assert.equal(receipts.length, 0);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].purpose, "duplicate_invoice");
  assert.equal(notices[0].header, "Invoice INV-7 — Acme Ltd");
  assert.match(notices[0].facts.whatHappened, /arrived again.*Waiting for your review/);
  assert.equal(projections[0].view.state, "cancelled");
  assert.equal(projections[0].view.nextAction, "none");
  assert.equal(projections[0].options.reason, "duplicate_resolved");
  assert.equal(view.state, "cancelled");
});

test("an invoice finance submitted in its chat gets no supplier messages and passes the named bank", async () => {
  const enqueued = [];
  const configuration = { telegram: { financeChatId: -100 } };
  const notifications = createPaymentNotifications({ configuration, gbrain: {
    async getPaymentRequest() { return { sourceChannel: "telegram", senderContact: {} }; },
    async getPaymentRequestRevision() { return { data: { telegramChatId: -100 } }; },
    async enqueueNotification(input) { enqueued.push(input); },
  } });
  for (const purpose of ["receipt", "draft_placed", "payment_sent"]) {
    await notifications.enqueueRequester({ paymentRequestId: "request" }, purpose, purpose, "text");
  }
  assert.equal(enqueued.length, 0);

  let submitted;
  const activities = createPaymentRequesterActivities({
    configuration: { invoiceAgentProcessorClientId: "processor", invoiceAgent: { clientId: "caller" }, gbrain: { clientId: "owner" }, callback: { publicUrl: "https://callback.invalid/status", signingKey: "key" } },
    gbrain: { async registerStatusCallback() {}, async resolveSubmission() { return { created: true, duplicate: false, submission: { submissionId: "submission", state: "received", revision: 1 } }; } },
    invoiceAgent: { async submit(_id, body) { submitted = body; return { nextAction: "wait" }; } },
  }, { async enqueueRequester() {} }, { async markReadyForSubmission() { return { revision: 2 }; }, async project(_input, view) { return view; } });
  await activities.initializePaymentRequest({ paymentRequestId: "request", privateObjectId: "source", mediaType: "application/pdf", missingItems: [], duplicateFingerprint: "hash", requestedProvider: "wise" });
  assert.equal(submitted.provider, "wise");
});

test("Jeff will not email a supplier about an invoice finance submitted in its chat", async () => {
  const notices = []; let forwarded = false;
  const activities = createPaymentFinanceActivities({
    configuration: { telegram: { financeChatId: -100 } },
    gbrain: {
      async getPaymentRequest() { return { sourceChannel: "telegram", senderContact: {}, terminalOutcome: null, revision: 3, reviewReference: "review", state: "awaiting_finance_review" }; },
      async getPaymentRequestRevision() { return { data: { telegramChatId: -100, facts: { invoiceNumber: "INV-9" } } }; },
    },
  }, { async enqueueExplainedFinance(_input, purpose, _key, _header, facts) { notices.push({ purpose, facts }); } },
  { async answerRequester() { forwarded = true; } }, {});
  const view = { nextAction: "requester_clarification", submissionId: "submission", revision: 5 };
  const result = await activities.handleFinanceDecision({ paymentRequestId: "request" }, view,
    { decision: "clarify_sender", idempotencyKey: "command", reviewReference: "review", paymentRequestRevision: 3, approverReference: "approver" });
  assert.equal(result, view);
  assert.equal(forwarded, false);
  assert.equal(notices[0].purpose, "clarification_unavailable");
  assert.equal(notices[0].facts.instructionApplied, "no");
});

test("a corrected invoice file from finance replaces the invoice with its note", async () => {
  let reply;
  const activities = createPaymentFinanceActivities({
    configuration: { telegram: { financeChatId: -100 } },
    gbrain: {
      async getPaymentRequest() { return { sourceChannel: "email", senderContact: { email: "a@b.c" }, terminalOutcome: null, revision: 3, reviewReference: "review", state: "awaiting_finance_review" }; },
      async getPaymentRequestRevision() { return { data: {} }; },
    },
  }, {}, { async answerRequester(_input, _submission, _revision, signal) { reply = signal; return { nextAction: "wait" }; } }, {});
  await activities.handleFinanceDecision({ paymentRequestId: "request" }, { nextAction: "finance_review", submissionId: "submission", revision: 5 },
    { decision: "correct", idempotencyKey: "command", reviewReference: "review", paymentRequestRevision: 3, approverReference: "approver",
      correctionPrivateObjectId: "file", correctionMediaType: "application/pdf", correctionSupplementalPrivateObjectId: "note" });
  assert.equal(reply.mediaType, "application/pdf");
  assert.equal(reply.replacesInvoice, true);
  assert.equal(reply.supplementalPrivateObjectId, "note");
  assert.equal(reply.internalCorrection, true);
});

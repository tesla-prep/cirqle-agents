import assert from "node:assert/strict";
import test from "node:test";
import { Runner } from "@openai/agents";
import { InvoiceEmailClassifier } from "../dist/invoice-classifier.js";
import { createIntakeActivities } from "../dist/temporal/intake-activities.js";

const facts = { supplierName: null, paymentRecipientName: null, invoiceNumber: null,
  amount: null, currency: null, dueDate: null, paymentReference: null };
const message = { messageId: "message", threadId: "thread", sender: "supplier@example.com",
  subject: "Invoice attached", internetMessageId: "<original@example.com>", plainText: "",
  attachments: [{ attachmentId: "pdf", fileName: "invoice.pdf", mediaType: "application/pdf", size: 10 }] };
const configuration = { features: { linkedInvoiceFetch: false }, invoiceAgentProcessorClientId: "processor", gbrain: { clientId: "owner" },
  business: { timeZone: "UTC", holidays: [] },
  limits: { maxAttachmentsPerMessage: 5, maxInvoicesPerMessage: 5, maxAttachmentBytes: 10000, statusPollMs: 1000, reportingPollMs: 60000 } };

test("classifier routes invoices without emitting completeness findings", async t => {
  const output = { kind: "payment_request", paymentRequestId: null, correctedAttachmentIndex: null, safeSummary: "Invoice attached",
    invoices: [{ source: "attachment", attachmentIndex: 0, facts }] };
  t.mock.method(Runner.prototype, "run", async () => ({ finalOutput: output }));
  const classifier = new InvoiceEmailClassifier({ baseUrl: "http://model.invalid/v1", authorizationServerUrl: "http://gbrain.invalid", clientId: "model", clientSecret: "secret", scope: "model_invocation", timeoutMs: 1000, modelName: "test" });
  try {
    const result = await classifier.classify({ message, guardedLinkAvailable: false, maxInvoices: 5, threadRequests: [] });
    assert.equal(result.invoices[0].source, "attachment");
    assert.equal(result.invoices[0].missingItems, undefined);
    // A model cannot append its own missing-field verdict to the routing contract.
    output.invoices[0].missingItems = ["amount"];
    await assert.rejects(classifier.classify({ message, guardedLinkAvailable: false, maxInvoices: 5, threadRequests: [] }));
  } finally { await classifier.close(); }
});

test("non-payment email is marked processed without scheduling a finance summary", async () => {
  const objects = []; const schedules = [];
  const activities = createIntakeActivities({ configuration,
    gmail: { async loadMessage() { return { ...message, attachments: [], plainText: "Product update" }; } },
    classifier: { async classify() { return { kind: "non_payment", safeSummary: "Ordinary email", invoices: [] }; } },
    gbrain: { async findPrivateObject() {}, async listPaymentRequests() { return []; },
      async savePrivateObject(input) { objects.push(input); },
      async createSchedule(input) { schedules.push(input); },
    },
  });

  assert.deepEqual(await activities.prepareGmailMessage("message"), { kind: "ignored" });
  assert.equal(schedules.length, 0);
  assert.equal(objects.length, 2);
  assert.equal(JSON.parse(objects[0].bytes.toString("utf8")).kind, "non_payment");
  assert.equal(objects[1].bytes.toString("utf8"), "non_payment");
});

test("PDF and body-only invoices with no visible financial facts reach handoff without missing-field gates", async () => {
  for (const source of ["attachment", "body"]) {
    const requests = []; const objects = [];
    const activities = createIntakeActivities({ configuration,
      gmail: { async loadMessage() { return { ...message, plainText: source === "body" ? "Please reimburse the purchase." : "" }; }, async loadAttachment() { return Buffer.from("PDF bytes"); } },
      classifier: { async classify() { return { kind: "payment_request", safeSummary: "Payment request", invoices: [{ source, attachmentIndex: source === "attachment" ? 0 : null, facts }] }; } },
      gbrain: { async findPrivateObject() {}, async listPaymentRequests() { return []; },
        async savePrivateObject(input) { objects.push(input); },
        async resolvePaymentRequest(input) { requests.push(input); return { created: true, paymentRequest: { requestId: input.requestId } }; },
      },
    });
    const work = await activities.prepareGmailMessage("message");
    assert.equal(work.kind, "payment_requests");
    assert.equal(work.requests.length, 1);
    assert.deepEqual(work.requests[0].missingItems, []);
    assert.deepEqual(requests[0].missingItems, []);
    assert.ok(objects.some(object => object.privateObjectId === work.requests[0].privateObjectId));
    assert.equal(work.requests[0].mediaType, source === "attachment" ? "application/pdf" : "text/plain");
  }
});

test("recovered intake discards old completeness findings but preserves source retrieval failures", async () => {
  for (const linkedRetrievalRejected of [false, true]) {
    const activities = createIntakeActivities({ configuration,
      gmail: { async loadMessage() { return message; } },
      classifier: { async classify() { assert.fail("Stored request should not be reclassified"); } },
      gbrain: { async findPrivateObject() {},
        async listPaymentRequests() { return [{ requestId: "request", state: "verifying", submissionId: null, sourceConversationReference: "thread", missingItems: ["amount", "currency", "invoiceAttachment"] }]; },
        async getPaymentRequestRevision() { return { data: { sourceMessageReference: "message", sourcePrivateObjectReference: "source",
          mediaType: "application/pdf", duplicateFingerprint: "a".repeat(64), batchSize: 1, linkedRetrievalRejected } }; },
      },
    });
    const work = await activities.prepareGmailMessage("message");
    assert.deepEqual(work.requests[0].missingItems, linkedRetrievalRejected ? ["invoiceAttachment"] : []);
  }
});

// One open request in the email's thread; the classifier stub returns the
// decision under test.
const replyMessage = { messageId: "reply-message", threadId: "thread", sender: "supplier@example.com",
  subject: "Re: Invoice", internetMessageId: "<reply@example.com>", inReplyToInternetMessageId: "<ours@example.com>",
  sentAt: "2026-09-30T10:00:00.000Z", plainText: "Here is the corrected invoice.",
  attachments: [{ attachmentId: "pdf", fileName: "invoice-v2.pdf", mediaType: "application/pdf", size: 10 }] };
const decision = (kind, extra = {}) => ({ kind, paymentRequestId: null, correctedAttachmentIndex: null, invoices: [],
  safeSummary: "The supplier wrote about the invoice.", ...extra });
function threadFixture({ state, classification, approved = false }) {
  const objects = new Map(); const notices = []; const documents = []; const classifierInputs = [];
  const request = { requestId: "request-1", sourceChannel: "email", sourceConversationReference: "thread",
    senderContact: { email: "supplier@example.com" }, state, revision: 4, missingItems: [],
    submissionId: "submission", reviewReference: null, terminalOutcome: null };
  const revision = { revision: 4, state, data: { facts: { invoiceNumber: "INV-1", supplierName: "Acme Ltd" },
    selectedProvider: "wise", sourceMessageReference: "original", outboundInternetMessageReferences: ["<ours@example.com>"],
    ...(approved ? { approvedClarificationReference: "questions" } : {}) } };
  if (approved) objects.set("questions", { bytes: Buffer.from("Please send the SWIFT code.") });
  const activities = createIntakeActivities({ configuration,
    gmail: { async loadMessage() { return structuredClone(replyMessage); }, async loadAttachment() { return Buffer.from("%PDF corrected"); } },
    classifier: { async classify(input) { classifierInputs.push(input); return classification; } },
    gbrain: {
      async findPrivateObject(id) { return objects.get(id); },
      async loadPrivateObject(id) { return objects.get(id).bytes; },
      async savePrivateObject(input) { objects.set(input.privateObjectId, input); },
      async listPaymentRequests() { return [request]; },
      async getPaymentRequestRevision() { return revision; },
      async resolvePaymentRequest(input) { return { created: true, paymentRequest: { requestId: input.requestId } }; },
    },
    notifications: {
      async enqueueExplainedFinance(input, purpose, _key, header, facts) { notices.push({ input, purpose, header, facts }); },
      async enqueueFinanceDocument(input, caption) { documents.push({ input, caption }); },
    },
  });
  const storedTexts = () => [...objects.values()].map(item => item.bytes.toString("utf8"));
  return { activities, notices, documents, classifierInputs, storedTexts };
}

test("a supplier reply before finance approval reaches its invoice, and the model sees the thread", async () => {
  const f = threadFixture({ state: "awaiting_finance_review", classification: decision("reply", { paymentRequestId: "request-1" }) });
  const work = await f.activities.prepareGmailMessage("reply-message");
  assert.equal(work.kind, "reply");
  assert.deepEqual(work.paymentRequestIds, ["request-1"]);
  assert.equal(work.reply.replacesInvoice, undefined);
  assert.deepEqual(f.classifierInputs[0].threadRequests, [{ requestId: "request-1", invoice: "Invoice INV-1",
    supplier: "Acme Ltd", status: "Waiting for your review", bankDraft: "none", questionsWeAsked: null, repliesToOurEmail: true }]);
});

test("a corrected invoice before any draft becomes the new invoice file", async () => {
  const f = threadFixture({ state: "awaiting_requester", approved: true,
    classification: decision("corrected_invoice", { paymentRequestId: "request-1", correctedAttachmentIndex: 0 }) });
  const work = await f.activities.prepareGmailMessage("reply-message");
  assert.equal(work.kind, "reply");
  assert.equal(work.reply.replacesInvoice, true);
  assert.equal(work.reply.mediaType, "application/pdf");
  assert.equal(f.classifierInputs[0].threadRequests[0].questionsWeAsked, "Please send the SWIFT code.");
});

test("a corrected invoice after the draft goes to finance with its file and changes nothing", async () => {
  const f = threadFixture({ state: "awaiting_payment_status",
    classification: decision("corrected_invoice", { paymentRequestId: "request-1", correctedAttachmentIndex: 0 }) });
  assert.deepEqual(await f.activities.prepareGmailMessage("reply-message"), { kind: "ignored" });
  assert.equal(f.classifierInputs[0].threadRequests[0].bankDraft, "Wise draft created");
  assert.equal(f.documents.length, 1);
  assert.match(f.notices[0].facts.whatHappened, /corrected version of this invoice after the Wise draft was created/);
  assert.match(f.notices[0].facts.nextStep, /changed nothing/);
  assert.ok(f.storedTexts().includes("routed_to_finance"));
});

test("a new invoice in the thread of a drafted one becomes a new request", async () => {
  const f = threadFixture({ state: "awaiting_payment_status", classification: decision("payment_request", {
    invoices: [{ source: "attachment", attachmentIndex: 0, facts }] }) });
  const work = await f.activities.prepareGmailMessage("reply-message");
  assert.equal(work.kind, "payment_requests");
  assert.equal(work.requests.length, 1);
  assert.equal(f.notices.length, 0);
});

test("an email Jeff cannot place goes to finance", async () => {
  const f = threadFixture({ state: "awaiting_requester", classification: decision("unclear") });
  assert.deepEqual(await f.activities.prepareGmailMessage("reply-message"), { kind: "ignored" });
  assert.equal(f.notices[0].input.paymentRequestId, "request-1");
  assert.match(f.notices[0].facts.whatHappened, /cannot tell/);
});

test("the routing decision is stored, so a retry does not ask the model again", async () => {
  const f = threadFixture({ state: "awaiting_finance_review", classification: decision("reply", { paymentRequestId: "request-1" }) });
  await f.activities.prepareGmailMessage("reply-message");
  await f.activities.prepareGmailMessage("reply-message");
  assert.equal(f.classifierInputs.length, 1);
});

test("the classifier refuses a thread decision it cannot back up", async t => {
  let output;
  t.mock.method(Runner.prototype, "run", async () => ({ finalOutput: output }));
  const classifier = new InvoiceEmailClassifier({ baseUrl: "http://model.invalid/v1", authorizationServerUrl: "http://gbrain.invalid", clientId: "model", clientSecret: "secret", scope: "model_invocation", timeoutMs: 1000, modelName: "test" });
  const listed = [{ requestId: "request-1", invoice: "Invoice INV-1", supplier: "Acme Ltd", status: "Waiting for your review",
    bankDraft: "none", questionsWeAsked: null, repliesToOurEmail: true }];
  const classify = threadRequests => classifier.classify({ message, guardedLinkAvailable: false, maxInvoices: 5, threadRequests });
  try {
    output = decision("reply", { paymentRequestId: "request-1" });
    await assert.rejects(classify([]));
    assert.equal((await classify(listed)).kind, "reply");
    output = decision("reply", { paymentRequestId: "request-9" });
    await assert.rejects(classify(listed));
    output = decision("corrected_invoice", { paymentRequestId: "request-1", correctedAttachmentIndex: 4 });
    await assert.rejects(classify(listed));
    output = decision("corrected_invoice", { paymentRequestId: "request-1", correctedAttachmentIndex: 0 });
    assert.equal((await classify(listed)).kind, "corrected_invoice");
  } finally { await classifier.close(); }
});

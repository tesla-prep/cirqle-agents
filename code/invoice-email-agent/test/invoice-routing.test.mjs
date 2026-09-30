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
const configuration = { features: { linkedInvoiceFetch: false }, invoiceAgentProcessorClientId: "processor",
  business: { timeZone: "UTC", holidays: [] },
  limits: { maxAttachmentsPerMessage: 5, maxInvoicesPerMessage: 5, maxAttachmentBytes: 10000, statusPollMs: 1000, reportingPollMs: 60000 } };

test("classifier routes invoices without emitting completeness findings", async t => {
  const output = { kind: "payment_request", safeSummary: "Invoice attached",
    invoices: [{ source: "attachment", attachmentIndex: 0, facts }] };
  t.mock.method(Runner.prototype, "run", async () => ({ finalOutput: output }));
  const classifier = new InvoiceEmailClassifier({ baseUrl: "http://model.invalid/v1", authorizationServerUrl: "http://gbrain.invalid", clientId: "model", clientSecret: "secret", scope: "model_invocation", timeoutMs: 1000, modelName: "test" });
  try {
    const result = await classifier.classify({ message, guardedLinkAvailable: false, maxInvoices: 5 });
    assert.equal(result.invoices[0].source, "attachment");
    assert.equal(result.invoices[0].missingItems, undefined);
    // A model cannot append its own missing-field verdict to the routing contract.
    output.invoices[0].missingItems = ["amount"];
    await assert.rejects(classifier.classify({ message, guardedLinkAvailable: false, maxInvoices: 5 }));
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
  assert.equal(objects.length, 1);
  assert.equal(objects[0].bytes.toString("utf8"), "non_payment");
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

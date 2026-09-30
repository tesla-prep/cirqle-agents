import assert from "node:assert/strict";
import test from "node:test";
import { createPaymentActivities } from "../dist/temporal/payment-activities.js";
import { createPaymentProjection } from "../dist/temporal/payment-projection.js";
import { createPaymentNotifications } from "../dist/temporal/payment-notifications.js";
import { InvoiceOutboxDispatcher } from "../dist/outbox-dispatcher.js";

const input = { paymentRequestId: "request", privateObjectId: "source", mediaType: "application/pdf", missingItems: [], sourceChannel: "email" };
const questionView = { schemaVersion: "1", submissionId: "submission", paymentRequestId: "request", revision: 4, state: "awaiting_clarification", nextAction: "requester_clarification", missingItems: ["invoiceDetails"], questions: [{ field: "invoiceDetails", question: "Please provide the SWIFT code." }], providerOptions: [], messages: [], duplicate: false };
function fixture() {
  let request = { requestId: "request", sourceChannel: "email", sourceConversationReference: "supplier-thread", senderContact: { email: "supplier@example.com" }, state: "awaiting_invoice_agent", revision: 3, missingItems: [], submissionId: "submission", reviewReference: null, terminalOutcome: null };
  let data = { sourceSubject: "Invoice INV-1", sourceInternetMessageReference: "<supplier@message>", sourcePrivateObjectReference: "source", mediaType: "application/pdf", downstreamSubmitted: true,
    facts: { invoiceNumber: "INV-1", supplierName: "Supplier Ltd" } };
  const objects = new Map(); const notifications = new Map(); const sent = []; const settlements = []; const answers = []; const chosen = [];
  let nextView = { ...questionView, revision: 5, state: "analyzing", nextAction: "wait", questions: [], missingItems: [] };
  const configuration = { gbrain: { clientId: "owner" }, invoiceAgentProcessorClientId: "processor", features: { outbound: true, callbacks: false }, telegram: { financeChatId: -100, employeeChatId: -200 } };
  const gbrain = {
    async getPaymentRequest() { return structuredClone(request); },
    async getPaymentRequestRevision() { return { revision: request.revision, state: request.state, data: structuredClone(data) }; },
    async appendPaymentRequest(update) {
      assert.equal(update.expectedRevision, request.revision);
      data = structuredClone(update.revision);
      request = { ...request, state: update.state, revision: request.revision + 1, missingItems: update.missingItems,
        ...(update.reviewReference ? { reviewReference: update.reviewReference } : {}) };
      return structuredClone(request);
    },
    async savePrivateObject(value) { const prior = objects.get(value.privateObjectId); if (prior) assert.deepEqual(prior, value.bytes); objects.set(value.privateObjectId, value.bytes); },
    async loadPrivateObject(id) { assert.ok(objects.has(id), `missing object ${id}`); return objects.get(id); },
    async findPrivateObject(id) { return objects.has(id) ? { privateObjectId: id } : undefined; },
    async enqueueNotification(value) {
      const prior = notifications.get(value.idempotencyKey);
      if (prior) assert.deepEqual(prior, value);
      notifications.set(value.idempotencyKey, value); return value.idempotencyKey;
    },
    async claimOutbox() { return { reservationToken: "reservation", deliveries: [...notifications.values()].map(value => ({ ...value, deliveryId: value.idempotencyKey })) }; },
    async settleOutbox(value) { settlements.push(value); },
  };
  let explain = async () => { throw new Error("model unavailable"); };
  let clarify = async () => { throw new Error("model unavailable"); };
  const finance = {
    async explainToFinance(facts) { return await explain(facts); },
    async composeClarification(input) { return await clarify(input); },
  };
  const dependencies = { configuration, gbrain, finance, invoiceAgent: {
    async answer(id, body) { answers.push({ id, body }); return nextView; },
    async chooseProvider(id, body) { chosen.push({ id, body }); return nextView; },
    async status() { return nextView; },
  } };
  const payment = createPaymentActivities(dependencies);
  const projection = createPaymentProjection(dependencies, createPaymentNotifications(dependencies));
  const dispatcher = new InvoiceOutboxDispatcher({ ...dependencies,
    gmail: { async sendReply(body) { sent.push(body); return { providerMessageId: "sent" }; }, async loadMessage() { return { threadId: "supplier-thread", internetMessageId: "<sent@message>" }; } },
    telegram: { async sendMessage() { return { providerMessageId: "42" }; } },
  });
  return { payment, projection, dispatcher, objects, notifications, answers, chosen, sent, settlements, gbrain,
    get request() { return request; }, get data() { return data; },
    setNextView(view) { nextView = view; },
    setExplainer(value) { explain = value; },
    setClarifier(value) { clarify = value; },
    decision(kind = "clarify_sender") { return { idempotencyKey: "human-1", approverReference: "human", paymentRequestRevision: request.revision, reviewReference: request.reviewReference, decision: kind }; },
  };
}

test("all missing-field questions go to finance before supplier contact", async () => {
  const f = fixture(); await f.projection.project(input, questionView, { reason: "status_refresh" });
  assert.equal(f.request.state, "awaiting_finance_review");
  // The invoice file and the questions about it reach finance together.
  const posted = [...f.notifications.values()];
  assert.equal(posted.length, 2);
  assert.ok(posted.every(item => item.category === "finance_notification"));
  assert.equal(posted.filter(item => item.purpose === "invoice_document").length, 1);
  assert.match(posted.find(item => item.purpose !== "invoice_document").payload.text, /SWIFT/);
  await f.dispatcher.dispatchOnce(); assert.equal(f.sent.length, 0);
});

test("human approval queues one supplier reply; retry and duplicate approval do not queue another", async () => {
  const f = fixture(); await f.projection.project(input, questionView, { reason: "status_refresh" });
  const decision = f.decision();
  await f.payment.handleFinanceDecision(input, questionView, decision);
  await f.payment.handleFinanceDecision(input, questionView, decision);
  await f.payment.handleFinanceDecision(input, questionView, { ...f.decision(), idempotencyKey: "human-2" });
  assert.equal([...f.notifications.values()].filter(item => item.purpose === "approved_clarification").length, 1);
  await f.dispatcher.dispatchOnce(); assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].threadId, "supplier-thread");
  assert.equal(f.sent[0].inReplyToInternetMessageId, "<supplier@message>");
  assert.match(f.sent[0].plainText, /SWIFT/);
  assert.equal(f.data.sentClarificationReference, decision.reviewReference);
  const confirmation = [...f.notifications.values()].find(item => item.purpose === "clarification_sent");
  assert.equal(confirmation.payload.text,
    "Invoice INV-1: the approved questions were emailed to supplier@example.com.");
});

test("new bank questions invalidate a queued approval and return to finance", async () => {
  const f = fixture(); await f.projection.project(input, questionView, { reason: "status_refresh" });
  const oldDecision = f.decision(); await f.payment.handleFinanceDecision(input, questionView, oldDecision);
  const newView = { ...questionView, revision: 6, questions: [{ field: "invoiceDetails", question: "Please provide the bank address as well." }] };
  await f.projection.project(input, newView, { reason: "status_refresh" });
  assert.equal(f.request.state, "awaiting_finance_review");
  assert.notEqual(f.request.reviewReference, oldDecision.reviewReference);
  await f.payment.handleFinanceDecision(input, newView, oldDecision);
  await f.dispatcher.dispatchOnce(); assert.equal(f.sent.length, 0);
});

test("same status refresh preserves an approved question set", async () => {
  const f = fixture(); await f.projection.project(input, questionView, { reason: "status_refresh" });
  await f.payment.handleFinanceDecision(input, questionView, f.decision());
  await f.projection.project(input, questionView, { reason: "status_refresh" });
  assert.equal(f.request.state, "awaiting_requester");
  await f.dispatcher.dispatchOnce(); assert.equal(f.sent.length, 1);
});

test("finance corrections are rechecked by Invoice Agent without changing supplier thread metadata", async () => {
  const f = fixture(); await f.projection.project(input, questionView, { reason: "status_refresh" });
  f.objects.set("correction", Buffer.from("SWIFT is in the footer on page 2; please recheck."));
  await f.payment.handleFinanceDecision(input, questionView, { ...f.decision("correct"), correctionPrivateObjectId: "correction" });
  assert.match(f.answers[0].body.text, /footer on page 2/);
  assert.equal(f.data.lastRequesterChannel, undefined);
  assert.equal(f.data.sourceInternetMessageReference, "<supplier@message>");
  assert.equal([...f.notifications.values()].filter(item => item.category === "requester_notification").length, 0);
});

test("finance can change the bank while Invoice Agent waits for details", async () => {
  const f = fixture(); await f.projection.project(input, questionView, { reason: "status_refresh" });
  const busy = { ...f.decision("process"), idempotencyKey: "human-busy", provider: "wise" };
  await f.payment.handleFinanceDecision(input, { ...questionView, nextAction: "wait" }, busy);
  assert.equal([...f.notifications.values()].find(item => item.purpose === "bank_choice_unavailable").payload.text,
    "Invoice INV-1 is being processed right now. Your bank choice was not applied; wait for the next update and try again.");
  await f.payment.handleFinanceDecision(input, questionView, { ...f.decision("process"), provider: "wise" });
  assert.deepEqual(f.chosen, [{ id: "submission", body: { schemaVersion: "1", expectedRevision: 4, idempotencyKey: "human-1", provider: "wise" } }]);
  assert.equal(f.request.state, "awaiting_invoice_agent");
});

test("a corrected invoice from the supplier reaches Invoice Agent as a new version and finance sees the file", async () => {
  const f = fixture();
  f.objects.set("reply-text", Buffer.from("Please find the corrected invoice attached."));
  await f.payment.answerRequester(input, "submission", 4, {
    idempotencyKey: "reply-1", messageId: "reply-1", privateObjectId: "corrected-pdf",
    supplementalPrivateObjectId: "reply-text", receivedAt: "2026-09-30T10:00:00.000Z", channel: "email",
    mediaType: "application/pdf", actorReference: "sender", replacesInvoice: true,
  });
  assert.deepEqual(f.answers[0].body.source, { kind: "private_object", privateObjectId: "corrected-pdf", mediaType: "application/pdf" });
  assert.match(f.answers[0].body.text, /corrected invoice attached/);
  const purposes = [...f.notifications.values()].map(item => item.purpose);
  assert.ok(purposes.includes("invoice_document"));
  assert.ok(purposes.includes("supplier_email"));
  assert.equal(f.data.currentInvoicePrivateObjectReference, "corrected-pdf");
});

test("reminders stay internal and legacy automatic clarification outbox jobs are suppressed", async () => {
  const f = fixture(); await f.payment.enqueueReminder(input, "first", ["invoiceDetails"], 1);
  await f.payment.enqueueReminder(input, "second", ["invoiceDetails"], 1);
  const reminders = [...f.notifications.values()];
  assert.ok(reminders.every(item => item.category === "finance_notification"));
  assert.equal(reminders[0].payload.text,
    "Invoice INV-1 is waiting for your response.\n\nWe still need: details requested in our last message. Please reply in this conversation with all available details. No reminder was sent to the supplier automatically.");
  assert.equal(reminders[1].payload.text,
    "Invoice INV-1 is still waiting for your response.\n\nWe still need: details requested in our last message. Please reply in this conversation with all available details. No reminder was sent to the supplier automatically.");
  f.notifications.set("legacy", { idempotencyKey: "legacy", category: "requester_notification", purpose: "clarification_required", paymentRequestId: "request", payload: { channel: "email", threadId: "supplier-thread", inReplyToInternetMessageId: "<supplier@message>", recipient: "supplier@example.com", subject: "Invoice", plainText: "Please provide SWIFT." } });
  await f.dispatcher.dispatchOnce(); assert.equal(f.sent.length, 0);
});

test("stalled and operator notifications explain the action without internal identifiers", async () => {
  const f = fixture();
  await f.payment.escalateStalled(input, ["invoiceDetails"], 1);
  await f.payment.reportSequenceGap(input, 2, 4);
  const texts = [...f.notifications.values()].map(item => item.payload.text);
  assert.ok(texts.includes(
    "Invoice INV-1 is still waiting for your response. Needed: details requested in our last message. Reply with the details or ask Jeff to contact the supplier.",
  ));
  assert.ok(texts.includes(
    "Invoice INV-1: payment-status updates arrived out of order (expected update 2, received 4). Automatic processing is paused for manual review.",
  ));
  assert.ok(texts.every(text => !text.includes("invoiceDetails")));
});

test("draft and manual-review notifications use the invoice number", async () => {
  const f = fixture();
  await f.projection.project(input, { ...questionView, state: "drafted", nextAction: "track_payment",
    missingItems: [], questions: [], draft: { provider: "wise", draftReference: "draft", status: "drafted" } },
  { reason: "status_refresh" });
  await f.projection.project(input, { ...questionView, revision: 7, state: "provider_status_unknown",
    nextAction: "operator", missingItems: [], questions: [] }, { reason: "status_refresh" });
  const byPurpose = new Map([...f.notifications.values()].map(item => [item.purpose, item.payload.text]));
  assert.equal(byPurpose.get("draft_created"),
    "Invoice INV-1: a Wise draft was created. The payment has not been sent yet.");
  assert.equal(byPurpose.get("operator_required"),
    "Invoice INV-1 needs manual review. Jeff could not determine a safe next step, so no payment status was assumed.");
});

test("a paid draft is announced to finance and the supplier", async () => {
  const f = fixture();
  await f.projection.project(input, { ...questionView, revision: 8, state: "payment_sent", nextAction: "none",
    missingItems: [], questions: [], selectedProvider: "revolut",
    draft: { provider: "revolut", draftReference: "draft", status: "payment_sent" } }, { reason: "status_refresh" });
  const byPurpose = new Map([...f.notifications.values()].map(item => [item.purpose, item]));
  assert.equal(byPurpose.get("payment_sent").category, "requester_notification");
  assert.match(byPurpose.get("payment_sent").payload.plainText, /reported as sent/);
  assert.equal(byPurpose.get("payment_confirmed").payload.text, "Invoice INV-1: Revolut reports the payment as sent.");
  assert.equal(f.request.state, "completed");
});

test("a draft the bank no longer holds is explained with that fact", async () => {
  const f = fixture(); const seen = [];
  f.setExplainer(async facts => { seen.push(facts); return "Explained."; });
  await f.projection.project(input, { ...questionView, revision: 9, state: "operator_required", nextAction: "operator",
    missingItems: [], questions: [], selectedProvider: "wise", operatorReason: "draft_missing" }, { reason: "status_refresh" });
  assert.equal(seen[0].whatHappened,
    "Wise no longer holds a payable draft for this invoice: it was deleted, declined, cancelled or returned.");
});

test("Jeff explains a stopped invoice from facts, and a retry posts the same text", async () => {
  const f = fixture(); const seen = [];
  f.setExplainer(async facts => { seen.push(facts); return `Wise never confirmed the draft (${seen.length}).`; });
  const stopped = { ...questionView, revision: 7, state: "operator_required", nextAction: "operator",
    missingItems: [], questions: [], selectedProvider: "wise", operatorReason: "unknown_outcome" };
  await f.projection.project(input, stopped, { reason: "status_refresh" });
  await f.projection.project(input, stopped, { reason: "status_refresh" });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].whatHappened, "Wise did not confirm whether the draft was created.");
  assert.match(seen[0].nextStep, /no payment was sent\. Check Wise for a draft/);
  const notice = [...f.notifications.values()].find(item => item.purpose === "operator_required");
  assert.equal(notice.payload.text, "Invoice INV-1 — Supplier Ltd\n\nWise never confirmed the draft (1).");
  assert.equal(f.data.selectedProvider, "wise");
  assert.equal(f.data.operatorReason, "unknown_outcome");
});

test("a refused instruction is explained with what was asked and that it was not applied", async () => {
  const f = fixture(); const seen = [];
  f.setExplainer(async facts => { seen.push(facts); return "Explained."; });
  await f.projection.project(input, questionView, { reason: "status_refresh" });
  await f.payment.handleFinanceDecision(input, questionView,
    { ...f.decision("process"), provider: "revolut", paymentRequestRevision: 1 });
  assert.equal(seen[0].instructionApplied, "no");
  assert.match(seen[0].whatHappened, /create the draft in Revolut.*older message/);
  const notice = [...f.notifications.values()].find(item => item.purpose === "stale_finance_decision");
  assert.equal(notice.payload.text, "Invoice INV-1 — Supplier Ltd\n\nExplained.");
});

test("the clarification Jeff writes is stored once and reused on a retry", async () => {
  const f = fixture(); let calls = 0;
  f.setClarifier(async () => `SWIFT is missing (${++calls}).`);
  await f.projection.project(input, questionView, { reason: "status_refresh" });
  await f.projection.project(input, questionView, { reason: "status_refresh" });
  assert.equal(calls, 1);
  const notice = [...f.notifications.values()].find(item => item.purpose === "clarification_review");
  assert.equal(notice.payload.text, "Invoice INV-1 — Supplier Ltd\n\nSWIFT is missing (1).");
});

test("a replacement invoice source is recorded without losing the original source or email thread", async () => {
  const f = fixture();
  await f.projection.project(input, questionView, { reason: "requester_reply", requesterReplyReference: "reply-2",
    invoiceSource: { privateObjectId: "updated-source", mediaType: "image/png" } });
  assert.equal(f.data.currentInvoicePrivateObjectReference, "updated-source");
  assert.equal(f.data.currentInvoiceMediaType, "image/png");
  assert.equal(f.data.sourcePrivateObjectReference, "source");
  assert.equal(f.data.sourceInternetMessageReference, "<supplier@message>");
});

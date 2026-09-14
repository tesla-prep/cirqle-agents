import assert from "node:assert/strict";
import test from "node:test";
import { createFinanceChatActivities, financeActionTargets } from "../dist/temporal/finance-chat-activities.js";
import { financeReplyBindingId } from "../dist/identifiers.js";

const invoice = (id, number = id) => ({ request: { requestId: id, revision: 4, reviewReference: `review-${id}`, state: "awaiting_finance_review", terminalOutcome: null, senderContact: {} }, revision: { data: { facts: { invoiceNumber: number }, sourcePrivateObjectReference: `source-${id}`, mediaType: "application/pdf", clarificationReference: `review-${id}` } } });
function fixture(invoices = [invoice("one", "INV-1")]) {
  const objects = new Map([["message", Buffer.from("Уточни у отправителя")]]);
  for (const item of invoices) { objects.set(item.request.reviewReference, Buffer.from("Please provide SWIFT.")); objects.set(`source-${item.request.requestId}`, Buffer.from("fake PDF for injected reader")); }
  const sent = []; const inspections = []; const contexts = []; let calls = 0;
  const configuration = { gbrain: { clientId: "owner" }, invoiceAgentProcessorClientId: "processor", telegram: { financeChatId: -100, financeApproverUserIds: new Set([7]) }, limits: { maxAttachmentBytes: 100000 }, features: { outbound: true } };
  const model = { output: { text: "Передаю на обработку.", action: "clarify_sender", paymentRequestId: "one", provider: null, correction: null }, inspect: false };
  const gbrain = {
    async findPrivateObject(id) { return objects.has(id) ? { privateObjectId: id } : undefined; },
    async loadPrivateObject(id) { assert.ok(objects.has(id)); return objects.get(id); },
    async savePrivateObject(input) { const prior = objects.get(input.privateObjectId); if (prior) assert.deepEqual(prior, input.bytes); objects.set(input.privateObjectId, input.bytes); },
    async listPaymentRequests() { return invoices.map(item => item.request); },
    async getPaymentRequest(id) { return invoices.find(item => item.request.requestId === id).request; },
    async getPaymentRequestRevision(id) { return invoices.find(item => item.request.requestId === id).revision; },
  };
  const activities = createFinanceChatActivities({ configuration, gbrain,
    finance: { async converse(input) { calls++; contexts.push(input.context); if (model.output.paymentRequestId) await input.readInvoice(model.output.paymentRequestId, model.inspect); return structuredClone(model.output); }, async inspectSource(media, bytes) { inspections.push({ media, bytes }); return "SWIFT is on page 2."; } },
    telegram: { async sendMessage(...args) { sent.push(args); return { providerMessageId: "99" }; } },
  });
  const message = { updateId: "update-1", privateObjectId: "message", userId: 7, chatId: -100, messageId: 10 };
  return { activities, model, message, objects, sent, inspections, contexts, configuration, get calls() { return calls; } };
}

test("free-form approval resolves one invoice and replays the stored turn without another model call", async () => {
  const f = fixture();
  const result = await f.activities.prepareFinanceTurn(f.message, []);
  assert.equal(result.decision.decision, "clarify_sender");
  assert.equal(result.paymentRequestId, "one");
  assert.equal(result.decision.reviewReference, "review-one");
  assert.deepEqual(await f.activities.prepareFinanceTurn(f.message, []), result);
  assert.equal(f.calls, 1);
});

test("ambiguous free text cannot approve one of several invoices", async () => {
  const f = fixture([invoice("one"), invoice("two")]);
  const result = await f.activities.prepareFinanceTurn(f.message, []);
  assert.equal(result.decision, undefined);
  await f.activities.deliverFinanceTurn(f.message, result.resultReference);
  assert.match(f.sent[0][1], /Specify which invoice/);
});

test("reply binding resolves an invoice but a reply to an old review cannot approve new questions", async () => {
  const f = fixture([invoice("one"), invoice("two")]);
  const message = { ...f.message, replyToMessageId: 42 };
  const binding = financeReplyBindingId(-100, "42");
  f.objects.set(binding, Buffer.from(JSON.stringify({ paymentRequestId: "one", reviewReference: "old-review" })));
  const result = await f.activities.prepareFinanceTurn(message, []);
  assert.equal(result.decision, undefined);
  const other = fixture([invoice("one"), invoice("two")]);
  other.objects.set(binding, Buffer.from(JSON.stringify({ paymentRequestId: "one", reviewReference: "review-one" })));
  assert.equal((await other.activities.prepareFinanceTurn(message, [])).decision.decision, "clarify_sender");
});

test("a bare answer resolves to the invoice the chat was just discussing", () => {
  // Refusing "да" because several invoices are open reads as a malfunction:
  // the human is plainly answering the question Jeff just asked.
  const invoices = [invoice("one", "1"), invoice("two", "2")];
  assert.deepEqual(financeActionTargets("да", invoices), []);
  assert.deepEqual(financeActionTargets("да", invoices, undefined, "two"), ["two"]);
  // A remembered invoice that is no longer open must not be resurrected.
  assert.deepEqual(financeActionTargets("да", invoices, undefined, "gone"), []);
});

test("invoice numbers match natural text without accidentally selecting another invoice", () => {
  assert.deepEqual(financeActionTargets("По инвойс1 уточни у отправителя", [invoice("one", "1"), invoice("two", "2")]), ["one"]);
  assert.deepEqual(financeActionTargets("invoice 1001", [invoice("one", "1"), invoice("two", "2")]), []);
  assert.deepEqual(financeActionTargets("INV-1", [invoice("one", "INV-1"), invoice("two", "INV-1")]), ["one", "two"]);
});

test("an informational document inspection retains conversation and has no mutation", async () => {
  const f = fixture(); f.model.inspect = true; f.model.output.action = "none";
  f.model.output.text = "SWIFT находится внизу второй страницы.";
  const result = await f.activities.prepareFinanceTurn(f.message, []);
  assert.equal(result.decision, undefined); assert.equal(f.inspections[0].media, "application/pdf");
  f.objects.set("followup", Buffer.from("Спасибо. А что дальше?"));
  await f.activities.prepareFinanceTurn({ ...f.message, updateId: "update-2", privateObjectId: "followup" }, [result.resultReference]);
  assert.match(f.contexts[1].conversation[0].assistant, /второй страницы/);
});

test("finance access fails closed and outbound-disabled mode cannot send chat messages", async () => {
  const f = fixture();
  await assert.rejects(f.activities.prepareFinanceTurn({ ...f.message, userId: 8 }, []), /access denied/);
  await assert.rejects(f.activities.prepareFinanceTurn({ ...f.message, chatId: -200 }, []), /access denied/);
  assert.equal(f.calls, 0);
  const result = await f.activities.prepareFinanceTurn(f.message, []);
  f.configuration.features.outbound = false;
  await f.activities.deliverFinanceTurn(f.message, result.resultReference);
  assert.equal(f.sent.length, 0);
});

test("chat replies use Telegram reply metadata and are not resent after an ambiguous retry", async () => {
  const f = fixture(); const result = await f.activities.prepareFinanceTurn(f.message, []);
  await f.activities.deliverFinanceTurn(f.message, result.resultReference);
  await f.activities.deliverFinanceTurn(f.message, result.resultReference);
  assert.equal(f.sent.length, 1); assert.equal(f.sent[0][2], 10);
  assert.equal(JSON.parse(f.objects.get(financeReplyBindingId(-100, "99"))).reviewReference, "review-one");
});

test("an acting turn shows the model's own explanation, matching the history it replays", async () => {
  const f = fixture(); const result = await f.activities.prepareFinanceTurn(f.message, []);
  assert.equal(result.decision.decision, "clarify_sender");
  await f.activities.deliverFinanceTurn(f.message, result.resultReference);
  assert.equal(f.sent[0][1], f.model.output.text);
  f.objects.set("followup", Buffer.from("Спасибо. А что дальше?"));
  await f.activities.prepareFinanceTurn({ ...f.message, updateId: "update-2", privateObjectId: "followup" }, [result.resultReference]);
  assert.equal(f.contexts[1].conversation[0].assistant, f.sent[0][1]);
});

test("document inspection uses a subsequently received invoice attachment", async () => {
  const item = invoice("one");
  item.revision.data.currentInvoicePrivateObjectReference = "updated-source";
  item.revision.data.currentInvoiceMediaType = "application/pdf";
  const f = fixture([item]);
  f.objects.set("updated-source", Buffer.from("updated invoice bytes"));
  f.model.inspect = true; f.model.output.action = "none";
  await f.activities.prepareFinanceTurn(f.message, []);
  assert.deepEqual(f.inspections[0].bytes, Buffer.from("updated invoice bytes"));
});

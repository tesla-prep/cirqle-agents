import assert from "node:assert/strict";
import test from "node:test";
import { createFinanceChatActivities, financeActionTargets } from "../dist/temporal/finance-chat-activities.js";
import { financeReplyBindingId } from "../dist/identifiers.js";
import { TelegramWebhookApplication } from "../dist/telegram-webhook.js";
import { Readable } from "node:stream";

const invoice = (id, number = id) => ({ request: { requestId: id, revision: 4, reviewReference: `review-${id}`, state: "awaiting_finance_review", terminalOutcome: null, senderContact: {} }, revision: { data: { facts: { invoiceNumber: number }, sourcePrivateObjectReference: `source-${id}`, mediaType: "application/pdf", clarificationReference: `review-${id}` } } });
function fixture(invoices = [invoice("one", "INV-1")]) {
  const objects = new Map([["message", Buffer.from("Уточни у отправителя")]]);
  for (const item of invoices) { objects.set(item.request.reviewReference, Buffer.from("Please provide SWIFT.")); objects.set(`source-${item.request.requestId}`, Buffer.from("fake PDF for injected reader")); }
  const sent = []; const inspections = []; const contexts = []; const saved = []; const resolved = []; const downloads = []; let calls = 0;
  const configuration = { gbrain: { clientId: "owner" }, invoiceAgentProcessorClientId: "processor", telegram: { financeChatId: -100, financeApproverUserIds: new Set([7]) }, limits: { maxAttachmentBytes: 100000, statusPollMs: 1, reportingPollMs: 2 }, business: { timeZone: "Europe/London", holidays: new Set() }, features: { outbound: true } };
  const model = { output: { text: "Передаю на обработку.", action: "clarify_sender", paymentRequestId: "one", provider: null, correction: null, invoice: null }, inspect: false, readAttachment: false };
  const gbrain = {
    async findPrivateObject(id) { return objects.has(id) ? { privateObjectId: id } : undefined; },
    async loadPrivateObject(id) { assert.ok(objects.has(id)); return objects.get(id); },
    async savePrivateObject(input) { const prior = objects.get(input.privateObjectId); if (prior) assert.deepEqual(prior, input.bytes); objects.set(input.privateObjectId, input.bytes); saved.push(input); },
    async resolvePaymentRequest(input) { resolved.push(input); return { created: true, paymentRequest: { requestId: input.requestId } }; },
    async listPaymentRequests() { return invoices.map(item => item.request); },
    async getPaymentRequest(id) { return invoices.find(item => item.request.requestId === id).request; },
    async getPaymentRequestRevision(id) { return invoices.find(item => item.request.requestId === id).revision; },
  };
  const activities = createFinanceChatActivities({ configuration, gbrain,
    finance: { async converse(input) { calls++; contexts.push(input.context); if (model.readAttachment) await input.readAttachment(); if (model.output.paymentRequestId && model.output.action !== "submit_invoice") await input.readInvoice(model.output.paymentRequestId, model.inspect); return structuredClone(model.output); }, async inspectSource(media, bytes) { inspections.push({ media, bytes }); return "SWIFT is on page 2."; } },
    telegram: { async sendMessage(...args) { sent.push(args); return { providerMessageId: "99" }; }, async downloadFile(fileId, maxBytes) { downloads.push({ fileId, maxBytes }); return Buffer.from("%PDF new invoice"); } },
  });
  const message = { updateId: "update-1", privateObjectId: "message", userId: 7, chatId: -100, messageId: 10 };
  return { activities, model, message, objects, sent, inspections, contexts, configuration, saved, resolved, downloads, get calls() { return calls; } };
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

test("an approver's PDF with a named bank becomes a new invoice carrying that bank, once", async () => {
  const f = fixture([]);
  f.objects.set("caption", Buffer.from("Оплати в ревалюте"));
  f.model.readAttachment = true;
  f.model.output = { text: "Передаю инвойс INV-9 на черновик в Revolut.", action: "submit_invoice", paymentRequestId: null, provider: "revolut", correction: null, invoice: { invoiceNumber: "INV-9", supplierName: "Acme Ltd" } };
  const message = { ...f.message, privateObjectId: "caption", attachment: { fileId: "telegram-file", mediaType: "application/pdf" } };
  const result = await f.activities.prepareFinanceTurn(message, []);
  assert.equal(f.contexts[0].attachment.mediaType, "application/pdf");
  assert.equal(f.inspections.length, 1, "the model may read the attached file");
  assert.equal(f.downloads.length, 1, "one message downloads its file once");
  assert.equal(result.decision, undefined);
  assert.equal(result.intake.requestedProvider, "revolut");
  assert.equal(result.intake.mediaType, "application/pdf");
  assert.equal(result.intake.sourceChannel, "telegram");
  const source = f.saved.find(item => item.privateObjectId === result.intake.privateObjectId);
  assert.deepEqual(source.bytes, Buffer.from("%PDF new invoice"));
  assert.equal(source.readerClientId, "processor");
  assert.deepEqual(f.objects.get(result.intake.supplementalPrivateObjectId), Buffer.from("Оплати в ревалюте"));
  assert.equal(f.resolved[0].revision.telegramChatId, -100);
  assert.deepEqual(f.resolved[0].revision.facts, { invoiceNumber: "INV-9", supplierName: "Acme Ltd" });
  assert.deepEqual(f.resolved[0].senderContact, {});
  // A retry replays the stored turn: same invoice, no second model call.
  const again = await f.activities.prepareFinanceTurn(message, []);
  assert.equal(f.calls, 1);
  assert.deepEqual(again.intake, result.intake);
  // Jeff's reply is bound to the new invoice, so people can answer it.
  await f.activities.deliverFinanceTurn(message, result.resultReference);
  assert.equal(JSON.parse(f.objects.get(financeReplyBindingId(-100, "99"))).paymentRequestId, result.intake.paymentRequestId);
});

test("an invoice without a named bank or caption carries no bank choice", async () => {
  const f = fixture([]);
  f.model.output = { text: "Передаю инвойс на обработку.", action: "submit_invoice", paymentRequestId: null, provider: null, correction: null, invoice: null };
  const message = { ...f.message, privateObjectId: undefined, attachment: { fileId: "telegram-file", mediaType: "image/jpeg" } };
  const result = await f.activities.prepareFinanceTurn(message, []);
  assert.equal(f.contexts[0].currentHumanMessage, "");
  assert.equal(result.intake.requestedProvider, undefined);
  assert.equal(result.intake.supplementalPrivateObjectId, undefined);
  assert.equal(result.intake.mediaType, "image/jpeg");
});

test("a file sent in reply to an invoice replaces that invoice", async () => {
  const f = fixture();
  f.objects.set(financeReplyBindingId(-100, "42"), Buffer.from(JSON.stringify({ paymentRequestId: "one", reviewReference: "review-one" })));
  f.model.output = { text: "Передаю исправленный инвойс на проверку.", action: "correct", paymentRequestId: "one", provider: null, correction: "IBAN fixed", invoice: null };
  const result = await f.activities.prepareFinanceTurn({ ...f.message, replyToMessageId: 42, attachment: { fileId: "telegram-file", mediaType: "application/pdf" } }, []);
  assert.equal(result.intake, undefined);
  assert.equal(result.decision.decision, "correct");
  assert.equal(result.decision.correctionMediaType, "application/pdf");
  assert.deepEqual(f.objects.get(result.decision.correctionPrivateObjectId), Buffer.from("%PDF new invoice"));
  assert.deepEqual(f.objects.get(result.decision.correctionSupplementalPrivateObjectId), Buffer.from("IBAN fixed"));
});

test("the finance chat takes an approver's invoice file and refuses files Jeff cannot read", async () => {
  const started = []; const saved = [];
  const app = new TelegramWebhookApplication({
    telegram: { webhookSecret: "secret", financeChatId: -100, financeApproverUserIds: new Set([7]), employeeChatId: -200, employeeUserIds: new Set([8]) },
    limits: { maxAttachmentBytes: 1024 * 1024 }, gbrain: { clientId: "owner" }, gmail: { mailboxAddress: "invoices@example.com" },
  }, { async savePrivateObject(input) { saved.push(input); } }, { async startFinanceChat(message) { started.push(message); } });
  let update = 0;
  const post = message => {
    const request = Readable.from([Buffer.from(JSON.stringify({ update_id: ++update, message: { message_id: update, date: 1, chat: { id: -100 }, from: { id: 7 }, ...message } }))]);
    request.headers = { "x-telegram-bot-api-secret-token": "secret" };
    return app.handle(request);
  };
  assert.deepEqual(await post({ caption: "в вайз", document: { file_id: "pdf-file", mime_type: "application/pdf", file_size: 2000 } }), { status: "accepted" });
  assert.deepEqual(started[0].attachment, { fileId: "pdf-file", mediaType: "application/pdf" });
  assert.deepEqual(saved[0].bytes, Buffer.from("в вайз"));
  await post({ photo: [{ file_id: "small" }, { file_id: "large", file_size: 5000 }] });
  assert.deepEqual(started[1].attachment, { fileId: "large", mediaType: "image/jpeg" });
  assert.equal(started[1].privateObjectId, undefined, "a file without a caption stores no text");
  assert.match((await post({ document: { file_id: "sheet", mime_type: "application/vnd.ms-excel" } })).text, /PDF, JPEG, PNG or WEBP/);
  assert.match((await post({ document: { file_id: "big", mime_type: "application/pdf", file_size: 2 * 1024 * 1024 } })).text, /larger than 1 MB/);
  assert.match((await post({ media_group_id: "album", photo: [{ file_id: "page-1" }] })).text, /one PDF/);
  assert.match((await post({ from: { id: 9 }, document: { file_id: "pdf-file", mime_type: "application/pdf" } })).text, /not authorized/);
  assert.equal(started.length, 2);
});

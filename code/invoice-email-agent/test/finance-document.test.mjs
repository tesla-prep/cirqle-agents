import assert from "node:assert/strict";
import test from "node:test";
import { InvoiceOutboxDispatcher } from "../dist/outbox-dispatcher.js";
import { TelegramAdapter } from "../dist/telegram-adapter.js";
import { financeReplyBindingId } from "../dist/identifiers.js";
import { createPaymentNotifications } from "../dist/temporal/payment-notifications.js";

function fixture() {
  const configuration = { features: { outbound: true, callbacks: false },
    telegram: { financeChatId: -100, employeeChatId: -200 },
    limits: { maxAttachmentBytes: 1024 }, gbrain: { clientId: "owner" } };
  const objects = new Map(); const queue = new Map(); const sends = []; const reads = [];
  let failure;
  const gbrain = {
    async enqueueNotification(input) {
      const prior = queue.get(input.idempotencyKey);
      if (prior) assert.deepEqual(prior.delivery, input);
      else queue.set(input.idempotencyKey, { delivery: structuredClone(input), state: "pending" });
      return input.idempotencyKey;
    },
    async claimOutbox(categories) {
      return { reservationToken: "reservation", deliveries: [...queue.entries()]
        .filter(([, item]) => item.state === "pending" && categories.includes(item.delivery.category))
        .map(([id, item]) => ({ ...item.delivery, deliveryId: id })) };
    },
    async settleOutbox(input) { Object.assign(queue.get(input.deliveryId), { state: input.outcome, settlement: input }); },
    async getPaymentRequest(id) { return { requestId: id }; },
    async findPrivateObject(id) { reads.push(id); return objects.get(id); },
    async loadPrivateObject(id, limit) {
      const object = objects.get(id); assert.ok(object.bytes.length <= limit, "bounded source read");
      return object.bytes;
    },
    async savePrivateObject(input) {
      if (failure === "binding") throw new Error("Private binding write failed");
      objects.set(input.privateObjectId, input);
    },
  };
  const telegram = { async sendDocument(chatId, document) {
    sends.push({ chatId, document });
    if (failure === "telegram") throw new Error("Connection lost after upload");
    return { providerMessageId: String(100 + sends.length) };
  } };
  const notifications = createPaymentNotifications({ configuration, gbrain });
  const dispatcher = new InvoiceOutboxDispatcher({ configuration, gbrain, telegram });
  return { configuration, objects, queue, sends, reads, notifications, dispatcher,
    failAt(value) { failure = value; },
    async enqueue(requestId, privateObjectId, mediaType, bytes) {
      objects.set(privateObjectId, { mediaType, bytes });
      await notifications.enqueueFinanceDocument({ paymentRequestId: requestId, privateObjectId, mediaType });
    },
  };
}

test("each invoice file is queued once, uploaded unchanged and reply-bound to its invoice", async () => {
  const f = fixture();
  const pdf = Buffer.from("%PDF-1.7\noriginal invoice bytes");
  const image = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]);
  await f.enqueue("invoice-1", "private-pdf", "application/pdf", pdf);
  await f.enqueue("invoice-1", "private-pdf", "application/pdf", pdf);
  await f.enqueue("invoice-2", "private-image", "image/png", image);
  assert.equal(f.queue.size, 2);
  for (const { delivery } of f.queue.values()) {
    assert.equal(delivery.payload.bytes, undefined);
    assert.equal(delivery.payload.document, undefined);
  }
  await f.dispatcher.dispatchOnce(); await f.dispatcher.dispatchOnce();
  assert.equal(f.sends.length, 2);
  assert.deepEqual(f.sends[0].document.bytes, pdf);
  assert.deepEqual(f.sends[1].document.bytes, image);
  assert.equal(f.sends[0].document.fileName, "invoice.pdf");
  assert.equal(f.sends[1].document.fileName, "invoice.png");
  assert.equal(f.sends[0].chatId, -100);
  assert.deepEqual(JSON.parse(f.objects.get(financeReplyBindingId(-100, "101")).bytes), {
    paymentRequestId: "invoice-1", reviewReference: null,
  });
  assert.equal(JSON.parse(f.objects.get(financeReplyBindingId(-100, "102")).bytes).paymentRequestId, "invoice-2");
});

test("body-only invoices are sent as the original text file", async () => {
  const f = fixture(); const body = Buffer.from("Invoice INV-123, 50 EUR");
  await f.enqueue("invoice-1", "private-text", "text/plain", body);
  await f.dispatcher.dispatchOnce();
  assert.equal(f.sends[0].document.fileName, "invoice.txt");
  assert.deepEqual(f.sends[0].document.bytes, body);
  assert.match(f.sends[0].document.caption, /Original payment request text/);
});

test("documents cannot be read or sent to the employee chat or when outbound is disabled", async () => {
  const f = fixture(); await f.enqueue("invoice-1", "private-pdf", "application/pdf", Buffer.from("pdf"));
  f.configuration.features.outbound = false;
  await f.dispatcher.dispatchOnce(); assert.equal(f.reads.length, 0); assert.equal(f.sends.length, 0);
  f.configuration.features.outbound = true;
  [...f.queue.values()][0].delivery.payload.chatId = -200;
  await f.dispatcher.dispatchOnce(); assert.equal(f.reads.length, 0); assert.equal(f.sends.length, 0);
});

test("unavailable or oversized private content is safely retryable before upload", async () => {
  for (const sourceFailure of ["missing", "oversized", "wrong media type"]) {
    const f = fixture(); await f.enqueue("invoice-1", "private-pdf", "application/pdf", Buffer.from("pdf"));
    if (sourceFailure === "missing") f.objects.delete("private-pdf");
    if (sourceFailure === "oversized") f.objects.get("private-pdf").bytes = Buffer.alloc(1025);
    if (sourceFailure === "wrong media type") f.objects.get("private-pdf").mediaType = "application/octet-stream";
    await f.dispatcher.dispatchOnce(); assert.equal(f.sends.length, 0);
    const item = [...f.queue.values()][0];
    assert.equal(item.state, "rejected"); assert.ok(item.settlement.retryAt);
  }
});

test("uncertain uploads and post-upload binding failures never retry the file automatically", async () => {
  for (const failure of ["telegram", "binding"]) {
    const f = fixture(); await f.enqueue("invoice-1", "private-pdf", "application/pdf", Buffer.from("pdf"));
    f.failAt(failure);
    await f.dispatcher.dispatchOnce(); await f.dispatcher.dispatchOnce();
    assert.equal(f.sends.length, 1);
    assert.equal([...f.queue.values()][0].state, "ambiguous");
    assert.equal([...f.queue.values()][0].settlement.retryAt, undefined);
  }
});

test("Telegram document adapter uses multipart upload with exact file bytes", async t => {
  const bytes = Buffer.from("%PDF-1.7\nUTF-8 реквизиты");
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.match(url, /\/sendDocument$/);
    assert.ok(init.body instanceof FormData);
    assert.equal(init.headers, undefined);
    assert.equal(init.body.get("chat_id"), "-100");
    assert.equal(init.body.get("caption"), "Инвойс INV-123");
    const file = init.body.get("document");
    assert.equal(file.name, "invoice.pdf"); assert.equal(file.type, "application/pdf");
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), bytes);
    return new Response(JSON.stringify({ ok: true, result: { message_id: 42 } }));
  });
  const adapter = new TelegramAdapter({ botToken: "test-token", timeoutMs: 1000 });
  assert.deepEqual(await adapter.sendDocument(-100, { bytes, mediaType: "application/pdf", fileName: "invoice.pdf", caption: "Инвойс INV-123" }), { providerMessageId: "42" });
});

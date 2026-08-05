import assert from "node:assert/strict";
import test from "node:test";
import { ClarificationStore } from "../dist/clarification-store.js";

function invoice(overrides = {}) {
  return {
    supplierName: "Example Supplier LLC",
    supplierAddress: null,
    supplierTaxId: null,
    supplierRegistrationId: null,
    paymentRecipientName: "Example Supplier LLC",
    invoiceNumber: "INV-100",
    invoiceDate: "2026-05-11",
    amount: "714.84",
    currency: null,
    dueDate: "2026-05-14",
    paymentReference: null,
    paymentPurpose: null,
    iban: null,
    bicSwift: null,
    accountNumber: null,
    routingCode: null,
    bankName: null,
    bankCountry: null,
    ...overrides,
  };
}

test("keeps accepted answers across sequential clarification questions", async () => {
  const store = new ClarificationStore(60_000, async () => undefined);
  const source = {
    type: "attachment",
    attachmentId: "a".repeat(64),
    mediaType: "application/pdf",
    expiresAt: "2026-08-05T20:00:00.000Z",
    supplementalText: "Account Number: 123456",
  };

  await store.set({
    chatId: 1,
    source,
    now: 1_000,
    result: {
      schemaVersion: "1",
      inputRevisionId: "revision-1",
      status: "needs_clarification",
      partialInvoice: invoice(),
      missingFields: ["currency", "paymentReference"],
      questions: [
        { field: "currency", question: "What is the currency?" },
        { field: "paymentReference", question: "What is the reference?" },
      ],
      fieldAssessments: [],
      blockingAmbiguities: [],
    },
  });

  await store.get(1, "USD", 1_001);
  await store.set({
    chatId: 1,
    source,
    now: 1_002,
    result: {
      schemaVersion: "1",
      inputRevisionId: "revision-1",
      status: "needs_clarification",
      partialInvoice: invoice({ currency: "USD" }),
      missingFields: ["paymentReference"],
      questions: [
        { field: "paymentReference", question: "What is the reference?" },
      ],
      fieldAssessments: [],
      blockingAmbiguities: [],
    },
  });

  const continuation = await store.get(1, "INV-100", 1_003);
  assert.equal(continuation?.kind, "analysis");
  if (continuation?.kind !== "analysis") {
    throw new Error("Expected an analysis continuation.");
  }
  assert.deepEqual(continuation.context.answers, [
    { field: "currency", answer: "USD" },
    { field: "paymentReference", answer: "INV-100" },
  ]);
  assert.deepEqual(
    new Set(continuation.context.missingFields),
    new Set(["currency", "paymentReference"]),
  );
  assert.equal(continuation.context.partialInvoice.currency, null);
  assert.equal(continuation.context.partialInvoice.paymentReference, null);
  assert.equal(
    continuation.source.supplementalText,
    "Account Number: 123456",
  );

  await store.clear(1);
});

test("accepts multiple field-bound answers from one Telegram message", async () => {
  const store = new ClarificationStore(60_000, async () => undefined);
  const source = { type: "text", text: "Example invoice" };

  await store.set({
    chatId: 2,
    source,
    now: 2_000,
    result: {
      schemaVersion: "1",
      inputRevisionId: "revision-2",
      status: "needs_clarification",
      partialInvoice: invoice({ paymentRecipientName: null }),
      missingFields: [
        "paymentRecipientName",
        "currency",
        "paymentReference",
      ],
      questions: [
        { field: "paymentRecipientName", question: "Who is the recipient?" },
        { field: "currency", question: "What is the currency?" },
        { field: "paymentReference", question: "What is the reference?" },
      ],
      fieldAssessments: [],
      blockingAmbiguities: [],
    },
  });

  const continuation = await store.get(
    2,
    [
      "paymentRecipientName: Example Supplier LLC",
      "currency: USD",
      "paymentReference: INV-100",
    ].join("\n"),
    2_001,
  );
  assert.equal(continuation?.kind, "analysis");
  if (continuation?.kind !== "analysis") {
    throw new Error("Expected an analysis continuation.");
  }
  assert.deepEqual(continuation.context.answers, [
    { field: "paymentRecipientName", answer: "Example Supplier LLC" },
    { field: "currency", answer: "USD" },
    { field: "paymentReference", answer: "INV-100" },
  ]);

  await store.clear(2);
});

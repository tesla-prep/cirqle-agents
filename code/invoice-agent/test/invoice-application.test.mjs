import assert from "node:assert/strict";
import test from "node:test";

import {
  InvoiceRecognitionApplication,
  invoiceResultToTelegramReply,
} from "../dist/invoice-application.js";

function invoice(overrides = {}) {
  return {
    supplierName: "Example Supplier LLC",
    supplierAddress: null,
    supplierTaxId: null,
    supplierRegistrationId: null,
    paymentRecipientName: null,
    invoiceNumber: "INV-100",
    invoiceDate: null,
    amount: "714.84",
    currency: null,
    dueDate: null,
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

function message(text, messageId) {
  return {
    source: "telegram",
    updateId: messageId,
    chatId: 10,
    messageId,
    sentAt: 1,
    senderTelegramUserId: 42,
    content: { kind: "text", text },
  };
}

test("calls the analyzer directly and returns every clarification question", async () => {
  const analyzerInputs = [];
  const mcpConnections = {
    getInvoiceAccessToken: async () => "unused",
    analyzeInvoice: async (input) => {
      analyzerInputs.push(input);
      if (!input.clarificationContext) {
        return {
          schemaVersion: "1",
          inputRevisionId: input.inputRevisionId,
          status: "needs_clarification",
          partialInvoice: invoice(),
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
        };
      }
      return {
        schemaVersion: "1",
        inputRevisionId: input.inputRevisionId,
        status: "analysis_complete",
        invoice: invoice({
          paymentRecipientName: "Example Supplier LLC",
          currency: "USD",
          paymentReference: "INV-100",
        }),
        fieldAssessments: [],
        blockingAmbiguities: [],
      };
    },
    createRevolutInvoicePaymentDraft: async ({ inputRevisionId }) => ({
      schemaVersion: "1",
      inputRevisionId,
      status: "draft_created",
      provider: "revolut",
      draftId: "draft-1",
      idempotentReplay: false,
    }),
  };
  const configuration = {
    telegramBotToken: "unused",
    allowedTelegramUserIds: new Set([42]),
    invoiceMcpUrl: "https://invoice.example/mcp",
    invoiceMcpClientId: "invoice-client",
    invoiceMcpClientSecret: "secret",
    revolutDraftMcpUrl: "https://invoice.example/mcp",
    revolutDraftMcpClientId: "draft-client",
    revolutDraftMcpClientSecret: "secret",
    attachmentUploadUrl: "https://invoice.example/invoice-attachments",
    limits: {
      maxTextCharacters: 20_000,
      maxMediaBytes: 10 * 1024 * 1024,
      maxQueueSize: 2,
      maxConcurrentRuns: 1,
      mcpTimeoutMs: 30_000,
      runTimeoutMs: 180_000,
      clarificationTtlMs: 60_000,
    },
  };
  const application = new InvoiceRecognitionApplication(
    configuration,
    mcpConnections,
  );

  const clarification = await application.handle(message("Example invoice", 1));
  assert.deepEqual(clarification, {
    kind: "needs_clarification",
    questions: [
      "paymentRecipientName: Who is the recipient?",
      "currency: What is the currency?",
      "paymentReference: What is the reference?",
    ],
  });
  assert.match(
    invoiceResultToTelegramReply(clarification),
    /paymentRecipientName: Who is the recipient\?[\s\S]*currency: What is the currency\?[\s\S]*paymentReference: What is the reference\?/,
  );

  const completed = await application.handle(message([
    "paymentRecipientName: Example Supplier LLC",
    "currency: USD",
    "paymentReference: INV-100",
  ].join("\n"), 2));
  assert.equal(completed.kind, "draft_created");
  assert.deepEqual(analyzerInputs[1].clarificationContext.answers, [
    { field: "paymentRecipientName", answer: "Example Supplier LLC" },
    { field: "currency", answer: "USD" },
    { field: "paymentReference", answer: "INV-100" },
  ]);

  await application.shutdown();
});

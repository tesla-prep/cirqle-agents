import assert from "node:assert/strict";
import test from "node:test";

import { InvoiceDraftToolService } from "../dist/invoice-draft-tool.js";
import { PaymentDraftToolError } from "../dist/payment-draft-domain.js";

const reference = {
  runId: "run-1",
  snapshotId: "snapshot-1",
  inputRevisionId: "revision-1",
};

const invoice = {
  supplierName: "Rochelle Miranda",
  supplierAddress: "123 Main Street",
  supplierTaxId: null,
  supplierRegistrationId: null,
  paymentRecipientName: "Rochelle Miranda",
  paymentRecipientEmail: null,
  paymentRecipientAccountType: null,
  paymentRecipientAddressLine1: null,
  paymentRecipientAddressCity: null,
  paymentRecipientAddressState: null,
  paymentRecipientAddressPostCode: null,
  paymentRecipientAddressCountry: null,
  invoiceNumber: "14114",
  invoiceDate: "2026-08-25",
  amount: "1.00",
  currency: "USD",
  dueDate: null,
  paymentReference: "14114",
  paymentPurpose: "Consulting",
  iban: null,
  bicSwift: null,
  accountNumber: null,
  routingCode: null,
  bankName: null,
  bankCountry: null,
};

function completeAnalysis(overrides = {}) {
  return {
    schemaVersion: "1",
    inputRevisionId: reference.inputRevisionId,
    status: "analysis_complete",
    invoice: { ...invoice, ...overrides },
    fieldAssessments: [],
    blockingAmbiguities: [],
  };
}

function harness({
  analysis = completeAnalysis(),
  createDraft = async ({ provider, inputRevisionId }) => ({
    schemaVersion: "1",
    status: "draft_created",
    provider,
    inputRevisionId,
    draftId: "draft-1",
    idempotentReplay: false,
  }),
} = {}) {
  const events = [];
  const draftInputs = [];
  const textSources = [];
  const waits = [];
  const cacheWrites = [];
  let analysisCalls = 0;
  let cachedAnalysis;
  const service = new InvoiceDraftToolService({
    async wait(milliseconds) {
      waits.push(milliseconds);
    },
    invoiceApi: {
      async createTextSource(identity, text) {
        textSources.push({ identity, text });
        return { status: "created", ...reference };
      },
      async loadAnalysisCache() {
        return cachedAnalysis
          ? { status: "ready", result: cachedAnalysis }
          : {
              status: "missing",
              input: {
                inputRevisionId: reference.inputRevisionId,
                text: "Invoice 14114",
              },
            };
      },
      async cacheAnalysisResult({ result }) {
        cachedAnalysis = result;
        cacheWrites.push(result.inputRevisionId);
      },
      async recordRunState(status) {
        events.push(["state", status.state]);
      },
      async saveDraftCreated({ result }) {
        events.push(["receipt", result.draftId]);
        return { status: "draft_created", deliveryId: "delivery-1" };
      },
      async saveDraftOperatorRequired({ reason }) {
        events.push(["operator", reason]);
        return { status: "operator_required", deliveryId: "delivery-operator" };
      },
    },
    analysis: {
      async analyzeInvoice() {
        analysisCalls += 1;
        return analysis;
      },
    },
    paymentDrafts: {
      async createInvoicePaymentDraft(input) {
        draftInputs.push(input);
        return await createDraft(input);
      },
    },
  });
  return {
    service,
    analysis,
    analysisCalls: () => analysisCalls,
    cacheWrites,
    draftInputs,
    events,
    textSources,
    waits,
  };
}

test("source analysis is cached by immutable revision", async () => {
  const { service, analysisCalls, cacheWrites, draftInputs, events } = harness();

  const first = await service.analyze(reference);
  const second = await service.analyze(reference);

  assert.equal(first.status, "analysis_complete");
  assert.deepEqual(second, first);
  assert.equal(analysisCalls(), 1);
  assert.deepEqual(cacheWrites, [reference.inputRevisionId]);
  assert.equal(draftInputs.length, 0);
  assert.deepEqual(events, [["state", "analyzing"]]);
});

test("text source is opened lazily from the exact user message", async () => {
  const { service, textSources } = harness();
  const identity = {
    channel: "mcp",
    actorId: "entity-andrey",
    requestId: "request-1",
  };

  const opened = await service.openTextSource(identity, "Invoice 14114");

  assert.deepEqual(textSources, [{ identity, text: "Invoice 14114" }]);
  assert.deepEqual(opened, reference);
});

test("an indirect answer can map a document value without storing the meta-answer", async () => {
  const { service, analysis, draftInputs } = harness({
    analysis: {
      schemaVersion: "1",
      inputRevisionId: reference.inputRevisionId,
      status: "needs_clarification",
      partialInvoice: { ...invoice, paymentRecipientName: null },
      missingFields: ["paymentRecipientName"],
      questions: [
        { field: "paymentRecipientName", question: "Who receives payment?" },
      ],
      fieldAssessments: [],
      blockingAmbiguities: ["recipient"],
    },
    createDraft: async () => {
      throw new PaymentDraftToolError(
        "revolut",
        "invalid_params",
        "Invoice must contain IBAN or accountNumber with routingCode.",
      );
    },
  });

  const firstAttempt = await service.create(
    reference,
    analysis,
    { provider: "revolut" },
  );
  assert.equal(firstAttempt.status, "needs_information");
  assert.deepEqual(firstAttempt.missingFields, ["paymentRecipientName"]);

  const result = await service.create(reference, analysis, {
    provider: "revolut",
    invoiceOverrides: { paymentRecipientName: "Rochelle Miranda" },
  });

  assert.equal(draftInputs[0].invoice.paymentRecipientName, "Rochelle Miranda");
  assert.notEqual(
    draftInputs[0].invoice.paymentRecipientName,
    "It's mentioned in the invoice",
  );
  assert.equal(result.status, "needs_information");
  assert.equal(
    result.providerMessage,
    "Invoice must contain IBAN or accountNumber with routingCode.",
  );
});

test("one free-form turn can supply a provider and several invoice overrides", async () => {
  const partialInvoice = {
    ...invoice,
    paymentRecipientName: null,
    accountNumber: null,
    routingCode: null,
    bankCountry: null,
  };
  const { service, analysis, draftInputs, events } = harness({
    analysis: {
      schemaVersion: "1",
      inputRevisionId: reference.inputRevisionId,
      status: "needs_clarification",
      partialInvoice,
      missingFields: ["paymentRecipientName"],
      questions: [
        { field: "paymentRecipientName", question: "Who receives payment?" },
      ],
      fieldAssessments: [],
      blockingAmbiguities: ["recipient"],
    },
  });

  const result = await service.create(reference, analysis, {
    provider: "wise",
    invoiceOverrides: {
      paymentRecipientName: "Rochelle Miranda LLC",
      accountNumber: "12345678",
      routingCode: "021000021",
      bankCountry: "US",
    },
  });

  assert.equal(result.status, "draft_created");
  assert.deepEqual(
    {
      provider: draftInputs[0].provider,
      recipient: draftInputs[0].invoice.paymentRecipientName,
      accountNumber: draftInputs[0].invoice.accountNumber,
      routingCode: draftInputs[0].invoice.routingCode,
      bankCountry: draftInputs[0].invoice.bankCountry,
    },
    {
      provider: "wise",
      recipient: "Rochelle Miranda LLC",
      accountNumber: "12345678",
      routingCode: "021000021",
      bankCountry: "US",
    },
  );
  assert.deepEqual(events, [
    ["state", "creating_draft"],
    ["receipt", "draft-1"],
  ]);
});

test("a Mercury international-recipient limitation is explained by the agent", async () => {
  const providerMessage = "Mercury requires an international-wire recipient to be set up through a recipient invite or the Mercury dashboard before an approval draft can be created";
  const { service, analysis, events } = harness({
    createDraft: async () => {
      throw new PaymentDraftToolError(
        "mercury",
        "mercury_recipient_not_found",
        providerMessage,
      );
    },
  });

  const result = await service.create(reference, analysis, { provider: "mercury" });

  assert.equal(result.status, "needs_information");
  assert.equal(result.providerMessage, providerMessage);
  assert.deepEqual(events, [
    ["state", "creating_draft"],
    ["state", "analyzing"],
  ]);
});

test("draft mutation requires the agent to choose a provider", async () => {
  const { service, analysis, draftInputs } = harness();

  await assert.rejects(
    async () => await service.create(reference, analysis, {}),
    /provider/,
  );

  assert.equal(draftInputs.length, 0);
});

test("provider validation details remain recoverable agent context", async () => {
  const { service, analysis, events } = harness({
    createDraft: async () => {
      throw new PaymentDraftToolError(
        "mercury",
        "mercury_recipient_details_required",
        "Recipient bank details are incomplete.",
        { missingFields: ["accountNumber", "routingNumber"] },
      );
    },
  });

  const result = await service.create(
    reference,
    analysis,
    { provider: "mercury" },
  );

  assert.equal(result.status, "needs_information");
  assert.deepEqual(result.missingFields, ["accountNumber", "routingCode"]);
  assert.deepEqual(result.invalidFields, []);
  assert.deepEqual(result.questions, []);
  assert.deepEqual(events, [
    ["state", "creating_draft"],
    ["state", "analyzing"],
  ]);
});

test("provider validation distinguishes invalid data from missing data", async () => {
  const { service, analysis, events } = harness({
    createDraft: async () => {
      throw new PaymentDraftToolError(
        "mercury",
        "invalid_params",
        "Invoice routingCode is not a valid US ABA routing number.",
        { invalidFields: ["routingCode"] },
      );
    },
  });

  const result = await service.create(
    reference,
    analysis,
    { provider: "mercury" },
  );

  assert.equal(result.status, "needs_information");
  assert.deepEqual(result.missingFields, []);
  assert.deepEqual(result.invalidFields, ["routingCode"]);
  assert.equal(
    result.providerMessage,
    "Invoice routingCode is not a valid US ABA routing number.",
  );
  assert.deepEqual(events, [
    ["state", "creating_draft"],
    ["state", "analyzing"],
  ]);
});

test("an unknown outcome is recovered through an idempotent provider replay", async () => {
  let attempt = 0;
  const { service, analysis, draftInputs, events, waits } = harness({
    createDraft: async ({ provider, inputRevisionId }) => {
      attempt += 1;
      if (attempt > 1) {
        return {
          schemaVersion: "1",
          status: "draft_created",
          provider,
          inputRevisionId,
          draftId: "draft-reconciled",
          idempotentReplay: true,
        };
      }
      throw new PaymentDraftToolError(
        "wise",
        "wise_draft_outcome_unknown",
        "The provider response could not be verified.",
      );
    },
  });

  const result = await service.create(reference, analysis, { provider: "wise" });

  assert.deepEqual(result, {
    status: "draft_created",
    provider: "wise",
    draftId: "draft-reconciled",
    idempotentReplay: true,
    deliveryId: "delivery-1",
  });
  assert.equal(draftInputs.length, 2);
  assert.deepEqual(waits, [1_000]);
  assert.deepEqual(events, [
    ["state", "creating_draft"],
    ["receipt", "draft-reconciled"],
  ]);
});

test("persistent ambiguity remains retryable without operator escalation", async () => {
  const { service, analysis, draftInputs, events, waits } = harness({
    createDraft: async () => {
      throw new PaymentDraftToolError(
        "wise",
        "wise_draft_outcome_unknown",
        "The provider response could not be verified.",
      );
    },
  });

  const result = await service.create(reference, analysis, { provider: "wise" });

  assert.equal(result.status, "reconciliation_pending");
  assert.equal(result.provider, "wise");
  assert.equal(draftInputs.length, 3);
  assert.deepEqual(waits, [1_000, 3_000]);
  assert.deepEqual(events, [
    ["state", "creating_draft"],
    ["state", "analyzing"],
  ]);
});

test("an ambiguous bank timeout is reconciled with the same draft request", async () => {
  let attempt = 0;
  const { service, analysis, draftInputs, events, waits } = harness({
    createDraft: async ({ provider, inputRevisionId }) => {
      attempt += 1;
      if (attempt === 1) {
        throw new PaymentDraftToolError(
          "wise",
          "wise_draft_outcome_unknown",
          "The bank request timed out before its outcome could be verified.",
        );
      }
      return {
        schemaVersion: "1",
        status: "draft_created",
        provider,
        inputRevisionId,
        draftId: "draft-after-timeout",
        idempotentReplay: true,
      };
    },
  });

  const result = await service.create(reference, analysis, { provider: "wise" });

  assert.equal(result.status, "draft_created");
  assert.equal(result.draftId, "draft-after-timeout");
  assert.equal(result.idempotentReplay, true);
  assert.equal(draftInputs.length, 2);
  assert.equal(draftInputs[0].inputRevisionId, draftInputs[1].inputRevisionId);
  assert.deepEqual(waits, [1_000]);
  assert.deepEqual(events, [
    ["state", "creating_draft"],
    ["receipt", "draft-after-timeout"],
  ]);
});

test("an idempotency conflict is never retried", async () => {
  const { service, analysis, draftInputs, events, waits } = harness({
    createDraft: async () => {
      throw new PaymentDraftToolError(
        "revolut",
        "idempotency_conflict",
        "The revision is already bound to different payment data.",
      );
    },
  });

  const result = await service.create(
    reference,
    analysis,
    { provider: "revolut" },
  );

  assert.equal(result.status, "operator_required");
  assert.equal(result.reason, "idempotency");
  assert.equal(draftInputs.length, 1);
  assert.deepEqual(waits, []);
  assert.deepEqual(events, [
    ["state", "creating_draft"],
    ["operator", "idempotency"],
  ]);
});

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
  paymentRecipientFirstName: null,
  paymentRecipientLastName: null,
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

function populatedFields(overrides = {}) {
  return Object.fromEntries(
    Object.entries({ ...invoice, ...overrides }).filter(([, value]) => value !== null),
  );
}

function harness({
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
  const sourceLoads = [];
  const service = new InvoiceDraftToolService({
    async wait(milliseconds) {
      waits.push(milliseconds);
    },
    invoiceApi: {
      async createTextSource(identity, text) {
        textSources.push({ identity, text });
        return { status: "created", ...reference };
      },
      async loadSource(input) {
        sourceLoads.push(input);
        return {
          kind: "text",
          inputRevisionId: reference.inputRevisionId,
          text: "Invoice 14114",
        };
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
    paymentDrafts: {
      async createInvoicePaymentDraft(input) {
        draftInputs.push(input);
        return await createDraft(input);
      },
    },
  });
  return { service, draftInputs, events, sourceLoads, textSources, waits };
}

test("the immutable source is loaded directly without an analyzer", async () => {
  const { service, sourceLoads, draftInputs, events } = harness();

  assert.deepEqual(await service.loadSource(reference), {
    kind: "text",
    inputRevisionId: reference.inputRevisionId,
    text: "Invoice 14114",
  });
  assert.deepEqual(sourceLoads, [reference]);
  assert.equal(draftInputs.length, 0);
  assert.deepEqual(events, []);
});

test("text source is opened lazily from the exact user message", async () => {
  const { service, textSources } = harness();
  const identity = {
    channel: "mcp",
    actorId: "entity-andrey",
    requestId: "request-1",
  };

  assert.deepEqual(await service.openTextSource(identity, "Invoice 14114"), reference);
  assert.deepEqual(textSources, [{ identity, text: "Invoice 14114" }]);
});

test("a missing payment reference is generated without user clarification", async () => {
  const { service, draftInputs } = harness();

  const result = await service.create(reference, {
    provider: "revolut",
    recipientType: "personal",
    invoiceFields: populatedFields({
      invoiceNumber: null,
      paymentPurpose: null,
      paymentReference: null,
    }),
  });

  assert.equal(result.status, "draft_created");
  assert.equal(draftInputs[0].invoice.paymentReference, "Invoice 2026-08-25");
});

for (const provider of ["revolut", "mercury", "wise"]) {
  test(`${provider} does not require a supplier when the payment recipient is known`, async () => {
    const { service, draftInputs } = harness();

    const result = await service.create(reference, {
      provider,
      recipientType: "personal",
      ...(provider === "mercury" ? { paymentRail: "ach" } : {}),
      invoiceFields: populatedFields({ supplierName: null }),
    });

    assert.equal(result.status, "draft_created");
    assert.equal(draftInputs[0].invoice.supplierName, null);
    assert.equal(draftInputs[0].invoice.paymentRecipientName, "Rochelle Miranda");
  });
}

test("one free-form turn can supply a provider and all grounded invoice fields", async () => {
  const { service, draftInputs, events } = harness();

  const result = await service.create(reference, {
    provider: "wise",
    recipientType: "business",
    invoiceFields: populatedFields({
      paymentRecipientName: "Rochelle Miranda LLC",
      accountNumber: "12345678",
      routingCode: "021000021",
      bankCountry: "US",
    }),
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
  assert.deepEqual(events, [["state", "creating_draft"], ["receipt", "draft-1"]]);
});

test("missing core values are returned as agent-readable information", async () => {
  const { service, draftInputs } = harness();

  const result = await service.create(reference, {
    provider: "wise",
    recipientType: "business",
    invoiceFields: { currency: "USD" },
  });

  assert.equal(result.status, "needs_information");
  assert.deepEqual(result.missingFields, ["paymentRecipientName", "amount"]);
  assert.equal(result.invoice.paymentReference, "Invoice payment");
  assert.equal(draftInputs.length, 0);
});

test("Revolut asks for a grounded recipient type before provider discovery", async () => {
  const { service, draftInputs } = harness();

  const result = await service.create(reference, {
    provider: "revolut",
    invoiceFields: populatedFields(),
  });

  assert.equal(result.status, "needs_information");
  assert.deepEqual(result.missingFields, ["recipientType"]);
  assert.equal(draftInputs.length, 0);
});

test("Revolut receives the grounded recipient type", async () => {
  const { service, draftInputs } = harness();

  const result = await service.create(reference, {
    provider: "revolut",
    recipientType: "business",
    invoiceFields: populatedFields(),
  });

  assert.equal(result.status, "draft_created");
  assert.equal(draftInputs[0].recipientType, "business");
});

test("Mercury asks for an explicit payment rail with provider options", async () => {
  const { service, draftInputs } = harness();

  const result = await service.create(reference, {
    provider: "mercury",
    recipientType: "business",
    invoiceFields: populatedFields(),
  });

  assert.equal(result.status, "needs_information");
  assert.deepEqual(result.missingFields, ["paymentRail"]);
  assert.deepEqual(result.providerOptions?.fieldValues?.paymentRail, [
    "ach",
    "domesticWire",
    "internationalWire",
  ]);
  assert.equal(draftInputs.length, 0);
});

test("dynamic provider fields survive the tool-to-gateway round trip", async () => {
  const { service, draftInputs } = harness();

  const result = await service.create(reference, {
    provider: "wise",
    recipientType: "personal",
    paymentRail: "swift_code",
    providerFields: {
      "details.dateOfBirth": "1986-04-12",
      "details.transferPurpose": "verification.transfers.purpose.pay.bills",
    },
    invoiceFields: populatedFields(),
  });

  assert.equal(result.status, "draft_created");
  assert.equal(draftInputs[0].paymentRail, "swift_code");
  assert.deepEqual(draftInputs[0].providerFields, {
    "details.dateOfBirth": "1986-04-12",
    "details.transferPurpose": "verification.transfers.purpose.pay.bills",
  });
});

test("unknown Revolut requirement names remain exact agent context", async () => {
  const { service } = harness({
    createDraft: async () => {
      throw new PaymentDraftToolError(
        "revolut",
        "revolut_counterparty_details_required",
        "Revolut requires more recipient details.",
        { missingFields: ["address"] },
      );
    },
  });

  const result = await service.create(reference, {
    provider: "revolut",
    recipientType: "business",
    invoiceFields: populatedFields(),
  });

  assert.equal(result.status, "needs_information");
  assert.deepEqual(result.missingFields, ["address"]);
  assert.equal(result.providerMessage, "Revolut requires more recipient details.");
});

test("provider validation details remain recoverable agent context", async () => {
  const { service, events } = harness({
    createDraft: async () => {
      throw new PaymentDraftToolError(
        "mercury",
        "mercury_recipient_details_required",
        "Recipient bank details are incomplete.",
        { missingFields: ["accountNumber", "routingNumber"] },
      );
    },
  });

  const result = await service.create(reference, {
    provider: "mercury",
    recipientType: "business",
    paymentRail: "ach",
    invoiceFields: populatedFields(),
  });

  assert.equal(result.status, "needs_information");
  assert.deepEqual(result.missingFields, ["accountNumber", "routingCode"]);
  assert.deepEqual(result.invalidFields, []);
  assert.equal(result.providerMessage, "Recipient bank details are incomplete.");
  assert.deepEqual(events, [["state", "creating_draft"], ["state", "analyzing"]]);
});

test("provider validation distinguishes invalid data from missing data", async () => {
  const { service } = harness({
    createDraft: async () => {
      throw new PaymentDraftToolError(
        "mercury",
        "invalid_params",
        "Invoice routingCode is not a valid US ABA routing number.",
        { invalidFields: ["routingCode"] },
      );
    },
  });

  const result = await service.create(reference, {
    provider: "mercury",
    recipientType: "business",
    paymentRail: "ach",
    invoiceFields: populatedFields(),
  });

  assert.equal(result.status, "needs_information");
  assert.deepEqual(result.missingFields, []);
  assert.deepEqual(result.invalidFields, ["routingCode"]);
  assert.equal(result.providerMessage, "Invoice routingCode is not a valid US ABA routing number.");
});

test("an unknown outcome is recovered through an idempotent provider replay", async () => {
  let attempt = 0;
  const { service, draftInputs, waits } = harness({
    createDraft: async ({ provider, inputRevisionId }) => {
      attempt += 1;
      if (attempt === 1) {
        throw new PaymentDraftToolError(
          "wise",
          "wise_draft_outcome_unknown",
          "The provider response could not be verified.",
        );
      }
      return {
        schemaVersion: "1",
        status: "draft_created",
        provider,
        inputRevisionId,
        draftId: "draft-reconciled",
        idempotentReplay: true,
      };
    },
  });

  const result = await service.create(reference, {
    provider: "wise",
    recipientType: "business",
    invoiceFields: populatedFields(),
  });

  assert.equal(result.status, "draft_created");
  assert.equal(result.draftId, "draft-reconciled");
  assert.equal(draftInputs.length, 2);
  assert.deepEqual(waits, [1_000]);
});

test("persistent ambiguity remains retryable without operator escalation", async () => {
  const { service, draftInputs, waits } = harness({
    createDraft: async () => {
      throw new PaymentDraftToolError(
        "wise",
        "wise_draft_outcome_unknown",
        "The provider response could not be verified.",
      );
    },
  });

  const result = await service.create(reference, {
    provider: "wise",
    recipientType: "business",
    invoiceFields: populatedFields(),
  });

  assert.equal(result.status, "reconciliation_pending");
  assert.equal(draftInputs.length, 3);
  assert.deepEqual(waits, [1_000, 3_000]);
});

test("an idempotency conflict is never retried", async () => {
  const { service, draftInputs, events, waits } = harness({
    createDraft: async () => {
      throw new PaymentDraftToolError(
        "revolut",
        "idempotency_conflict",
        "The revision is already bound to different payment data.",
      );
    },
  });

  const result = await service.create(reference, {
    provider: "revolut",
    recipientType: "personal",
    invoiceFields: populatedFields(),
  });

  assert.equal(result.status, "operator_required");
  assert.equal(result.reason, "idempotency");
  assert.equal(draftInputs.length, 1);
  assert.deepEqual(waits, []);
  assert.deepEqual(events, [["state", "creating_draft"], ["operator", "idempotency"]]);
});

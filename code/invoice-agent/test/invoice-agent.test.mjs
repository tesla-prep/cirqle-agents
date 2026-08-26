import assert from "node:assert/strict";
import test from "node:test";

import {
  InvoiceAgentRuntime,
  invoiceAgentSourceContext,
} from "../dist/invoice-agent.js";

const reference = {
  runId: "run-1",
  snapshotId: "snapshot-1",
  inputRevisionId: "revision-1",
};

const invoice = {
  supplierName: "Synthetic Supplier Ltd",
  supplierAddress: null,
  supplierTaxId: null,
  supplierRegistrationId: null,
  paymentRecipientName: "Synthetic Supplier Ltd",
  paymentRecipientEmail: null,
  paymentRecipientAccountType: null,
  paymentRecipientAddressLine1: null,
  paymentRecipientAddressCity: null,
  paymentRecipientAddressState: null,
  paymentRecipientAddressPostCode: null,
  paymentRecipientAddressCountry: null,
  invoiceNumber: "INV-100",
  invoiceDate: null,
  amount: "125.00",
  currency: "EUR",
  dueDate: null,
  paymentReference: "INV-100",
  paymentPurpose: null,
  iban: null,
  bicSwift: null,
  accountNumber: null,
  routingCode: null,
  bankName: null,
  bankCountry: null,
};

function analysis() {
  return {
    schemaVersion: "1",
    inputRevisionId: reference.inputRevisionId,
    status: "analysis_complete",
    invoice,
    invalidFields: ["iban"],
    fieldAssessments: [],
    blockingAmbiguities: [],
  };
}

test("source context distinguishes invalid fields from absent values", () => {
  assert.deepEqual(invoiceAgentSourceContext(analysis()).invalidFields, ["iban"]);
  assert.equal(invoiceAgentSourceContext(analysis()).invoice.iban, null);
});

test("workedMs includes invoice analysis before the model turn", async () => {
  let now = 1_000;
  const originalNow = Date.now;
  Date.now = () => now;
  const runtime = new InvoiceAgentRuntime(
    {
      gbrainModelAuthToken: "synthetic-token",
      gbrainModelBaseUrl: "https://gbrain.invalid/v1",
      gbrainModelName: "synthetic-model",
      limits: { maxModelTurns: 2, runTimeoutMs: 60_000 },
    },
    {
      async analyze() {
        now += 40_000;
        return analysis();
      },
    },
  );
  runtime.runner = {
    async run() {
      now += 5_000;
      return { finalOutput: "Which bank should I use?" };
    },
  };

  try {
    const result = await runtime.run({
      sourceIdentity: {
        channel: "mcp",
        actorId: "synthetic-client",
        requestId: "synthetic-request",
      },
      invoiceReference: reference,
      currentMessage: "Create a draft",
      conversation: [],
    });

    assert.equal(result.workedMs, 45_000);
    assert.equal(result.message, "Which bank should I use?");
  } finally {
    Date.now = originalNow;
    await runtime.close();
  }
});

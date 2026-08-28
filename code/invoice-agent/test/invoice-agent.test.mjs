import assert from "node:assert/strict";
import test from "node:test";

import { InvoiceAgentRuntime } from "../dist/invoice-agent.js";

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
    status: "needs_clarification",
    partialInvoice: { ...invoice, paymentRecipientName: null },
    missingFields: ["paymentRecipientName"],
    questions: [{
      field: "paymentRecipientName",
      question: "Who should receive the payment?",
    }],
    invalidFields: ["iban"],
    fieldAssessments: [{
      field: "supplierName",
      confidence: "high",
      evidence: [{
        source: "document",
        page: 1,
        text: "FROM Rochelle Miranda",
      }],
    }],
    blockingAmbiguities: [
      "The supplier may or may not be the payment recipient.",
    ],
  };
}

test("workedMs includes invoice analysis before the model turn", async () => {
  let now = 1_000;
  let modelInput;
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
    async run(_agent, input) {
      now += 5_000;
      modelInput = JSON.parse(input);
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
    assert.deepEqual(modelInput.invoiceSource.invalidFields, ["iban"]);
    assert.equal(modelInput.invoiceSource.invoice.iban, null);
    assert.deepEqual(modelInput.invoiceSource.questions, [{
      field: "paymentRecipientName",
      question: "Who should receive the payment?",
    }]);
    assert.deepEqual(modelInput.invoiceSource.fieldAssessments, [{
      field: "supplierName",
      evidence: [{
        source: "document",
        page: 1,
        text: "FROM Rochelle Miranda",
      }],
    }]);
    assert.equal(
      Object.hasOwn(modelInput.invoiceSource.fieldAssessments[0], "confidence"),
      false,
    );
  } finally {
    Date.now = originalNow;
    await runtime.close();
  }
});

test("the runtime never substitutes a canned user-facing message", async () => {
  const runtime = new InvoiceAgentRuntime(
    {
      gbrainModelAuthToken: "synthetic-token",
      gbrainModelBaseUrl: "https://gbrain.invalid/v1",
      gbrainModelName: "synthetic-model",
      limits: { maxModelTurns: 2, runTimeoutMs: 60_000 },
    },
    {
      async analyze() {
        return analysis();
      },
    },
  );
  runtime.runner = {
    async run() {
      return { finalOutput: "" };
    },
  };

  try {
    await assert.rejects(
      runtime.run({
        sourceIdentity: {
          channel: "mcp",
          actorId: "synthetic-client",
          requestId: "synthetic-request",
        },
        invoiceReference: reference,
        currentMessage: "Create a draft",
        conversation: [],
      }),
      /returned no user-facing message/,
    );
  } finally {
    await runtime.close();
  }
});

test("the model receives three direct bank tools and no generic draft tool", async () => {
  const runtime = new InvoiceAgentRuntime(
    {
      gbrainModelAuthToken: "synthetic-token",
      gbrainModelBaseUrl: "https://gbrain.invalid/v1",
      gbrainModelName: "synthetic-model",
      limits: { maxModelTurns: 2, runTimeoutMs: 60_000 },
    },
    {},
  );

  try {
    const [revolutTool, mercuryTool, wiseTool] = runtime.agent.tools;
    assert.deepEqual(
      runtime.agent.tools.map((bankTool) => bankTool.name),
      [
        "create_revolut_invoice_payment_draft",
        "create_mercury_invoice_payment_draft",
        "create_wise_invoice_payment_draft",
      ],
    );
    assert.equal(
      revolutTool.parameters.properties.invoiceOverrides.anyOf[0].type,
      "array",
    );
    assert.ok(revolutTool.parameters.properties.transferReasonCode);
    assert.equal(mercuryTool.parameters.properties.transferReasonCode, undefined);
    assert.equal(wiseTool.parameters.properties.transferReasonCode, undefined);
    assert.match(
      runtime.agent.instructions,
      /Never store a phrase that refers to the invoice as a field value/,
    );
    assert.match(
      runtime.agent.instructions,
      /If the requested field is null and invoiceSource\s+contains only a related field/,
    );
    assert.match(
      runtime.agent.instructions,
      /ask the user to\s+confirm it before adding an override/,
    );
    assert.match(
      runtime.agent.instructions,
      /If several values could apply, name the candidates/,
    );
  } finally {
    await runtime.close();
  }
});

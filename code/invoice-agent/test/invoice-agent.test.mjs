import assert from "node:assert/strict";
import test from "node:test";

import { InvoiceAgentRuntime } from "../dist/invoice-agent.js";

const reference = {
  runId: "run-1",
  snapshotId: "snapshot-1",
  inputRevisionId: "revision-1",
};

function configuration() {
  return {
    gbrainModelAuthToken: "synthetic-token",
    gbrainModelBaseUrl: "https://gbrain.invalid/v1",
    gbrainModelName: "synthetic-model",
    limits: { maxModelTurns: 2, runTimeoutMs: 60_000 },
  };
}

test("workedMs includes loading the raw invoice before the model turn", async () => {
  let now = 1_000;
  let modelInput;
  const originalNow = Date.now;
  Date.now = () => now;
  const pdf = Buffer.from("%PDF-1.7\nsynthetic invoice");
  const runtime = new InvoiceAgentRuntime(configuration(), {
    async loadSource() {
      now += 40_000;
      return {
        kind: "attachment",
        inputRevisionId: reference.inputRevisionId,
        mediaType: "application/pdf",
        byteLength: pdf.length,
        supplementalText: "Use Revolut",
        bytes: pdf,
      };
    },
  });
  runtime.runner = {
    async run(_agent, input) {
      now += 5_000;
      modelInput = input;
      return { finalOutput: "Which amount should I use?" };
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
    assert.equal(result.message, "Which amount should I use?");
    assert.equal(modelInput.length, 1);
    const text = JSON.parse(modelInput[0].content[0].text);
    assert.deepEqual(text.savedInvoiceSource, {
      kind: "attachment",
      mediaType: "application/pdf",
      supplementalText: "Use Revolut",
    });
    assert.deepEqual(modelInput[0].content[1], {
      type: "input_file",
      file: `data:application/pdf;base64,${pdf.toString("base64")}`,
      filename: "invoice.pdf",
    });
  } finally {
    Date.now = originalNow;
    await runtime.close();
  }
});

test("an image source is passed as native model image input", async () => {
  const image = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  const runtime = new InvoiceAgentRuntime(configuration(), {
    async loadSource() {
      return {
        kind: "attachment",
        inputRevisionId: reference.inputRevisionId,
        mediaType: "image/png",
        byteLength: image.length,
        bytes: image,
      };
    },
  });
  let modelInput;
  runtime.runner = {
    async run(_agent, input) {
      modelInput = input;
      return { finalOutput: "I need the bank choice." };
    },
  };

  try {
    await runtime.run({
      sourceIdentity: {
        channel: "mcp",
        actorId: "synthetic-client",
        requestId: "synthetic-request",
      },
      invoiceReference: reference,
      currentMessage: "Read this",
      conversation: [],
    });
    assert.deepEqual(modelInput[0].content[1], {
      type: "input_image",
      image: `data:image/png;base64,${image.toString("base64")}`,
      detail: "high",
    });
  } finally {
    await runtime.close();
  }
});

test("the runtime never substitutes a canned user-facing message", async () => {
  const runtime = new InvoiceAgentRuntime(configuration(), {
    async loadSource() {
      return {
        kind: "text",
        inputRevisionId: reference.inputRevisionId,
        text: "Invoice INV-100",
      };
    },
  });
  runtime.runner = { async run() { return { finalOutput: "" }; } };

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

test("the model receives a saved-recipient lookup, three direct bank tools, and no analyzer tool", async () => {
  const runtime = new InvoiceAgentRuntime(configuration(), {});

  try {
    const [savedRecipientsTool, ...bankTools] = runtime.agent.tools;
    const [revolutTool, mercuryTool, wiseTool] = bankTools;
    assert.deepEqual(
      runtime.agent.tools.map((agentTool) => agentTool.name),
      [
        "list_saved_payment_recipients",
        "create_revolut_invoice_payment_draft",
        "create_mercury_invoice_payment_draft",
        "create_wise_invoice_payment_draft",
      ],
    );
    assert.deepEqual(Object.keys(savedRecipientsTool.parameters.properties), ["provider", "currency"]);
    assert.equal(
      revolutTool.parameters.properties.invoiceFields.anyOf[0].type,
      "array",
    );
    assert.ok(revolutTool.parameters.properties.transferReasonCode);
    assert.ok(revolutTool.parameters.properties.recipientType);
    assert.equal(mercuryTool.parameters.properties.transferReasonCode, undefined);
    assert.equal(wiseTool.parameters.properties.transferReasonCode, undefined);
    for (const bankTool of bankTools) {
      assert.ok(bankTool.parameters.properties.savedRecipientId);
      assert.ok(bankTool.parameters.properties.confirmNewRecipient);
      assert.ok(bankTool.parameters.properties.recipientType);
      assert.ok(bankTool.parameters.properties.paymentRail);
      assert.ok(bankTool.parameters.properties.providerFields);
      assert.match(
        bankTool.description,
        /A missing paymentReference is generated automatically/,
      );
      assert.match(
        bankTool.description,
        /supplierName is optional when paymentRecipientName is known/,
      );
    }
    assert.match(runtime.agent.instructions, /Analyze invoice text, PDFs, and images yourself/);
    assert.match(
      runtime.agent.instructions,
      /Only call a bank tool when the current message requests a draft or answers a\s+clarification for the active draft/,
    );
    assert.match(
      runtime.agent.instructions,
      /For greetings, general questions, or\s+unrelated messages, reply without calling a bank tool/,
    );
    assert.match(
      runtime.agent.instructions,
      /If the bank, amount, currency, payment recipient, or recipient type is missing\s+or ambiguous/,
    );
    assert.match(
      runtime.agent.instructions,
      /ask one concise clarification message covering all such core items/,
    );
    assert.match(
      runtime.agent.instructions,
      /Do not preemptively ask for\s+provider-specific fields/,
    );
    assert.match(
      runtime.agent.instructions,
      /When a bank tool returns missingFields or invalidFields, treat the complete\s+returned set as one batch/,
    );
    assert.match(
      runtime.agent.instructions,
      /Re-read the original invoice for every reported\s+field/,
    );
    assert.match(
      runtime.agent.instructions,
      /ask about every unresolved\s+item in one message/,
    );
    assert.match(
      runtime.agent.instructions,
      /Never ask about them one at a time or defer an item already\s+reported by the tool to a later turn/,
    );
    assert.match(runtime.agent.instructions, /call the tool again\s+with the values found/);
    assert.match(runtime.agent.instructions, /free-form conversation context/);
    assert.match(runtime.agent.instructions, /Never copy internal error\s+messages mechanically/);
    assert.match(runtime.agent.instructions, /only when the bank tool\s+confirms success/);
    assert.match(runtime.agent.instructions, /call list_saved_payment_recipients for that bank and the\s+invoice currency before asking the user anything about the payment recipient/);
    assert.match(runtime.agent.instructions, /A different legal entity, country,\s+or person is a different payee/);
    assert.match(runtime.agent.instructions, /call the tool again with confirmNewRecipient only after the user\s+explicitly confirms/);
    assert.doesNotMatch(runtime.agent.instructions, /analyze_invoice|invoiceOverrides/);
  } finally {
    await runtime.close();
  }
});

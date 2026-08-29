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

test("the model receives three direct bank tools and no analyzer tool", async () => {
  const runtime = new InvoiceAgentRuntime(configuration(), {});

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
      revolutTool.parameters.properties.invoiceFields.anyOf[0].type,
      "array",
    );
    assert.ok(revolutTool.parameters.properties.transferReasonCode);
    assert.ok(revolutTool.parameters.properties.recipientType);
    assert.equal(mercuryTool.parameters.properties.transferReasonCode, undefined);
    assert.equal(wiseTool.parameters.properties.transferReasonCode, undefined);
    for (const bankTool of runtime.agent.tools) {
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
    assert.match(runtime.agent.instructions, /Analyze invoice text and media yourself/);
    assert.match(
      runtime.agent.instructions,
      /call the matching bank tool in that turn with\s+every grounded value available/,
    );
    assert.match(
      runtime.agent.instructions,
      /Never predict a bank's\s+requirements before this first tool call/,
    );
    assert.match(
      runtime.agent.instructions,
      /do not ask for\s+a missing or ambiguous invoice value before the first bank-tool call/,
    );
    assert.match(runtime.agent.instructions, /multiple\s+plausible payment amounts/);
    assert.match(runtime.agent.instructions, /include every concrete value/);
    assert.match(runtime.agent.instructions, /exact returned field name/);
    assert.match(runtime.agent.instructions, /do not substitute a related invoice value/);
    assert.match(
      runtime.agent.instructions,
      /re-examine the original invoice source specifically for those fields/,
    );
    assert.match(runtime.agent.instructions, /call the same bank tool again/);
    assert.match(
      runtime.agent.instructions,
      /present it as a candidate and\s+ask the user to confirm the mapping/,
    );
    assert.match(runtime.agent.instructions, /never invent or externally enrich/);
    assert.doesNotMatch(runtime.agent.instructions, /enough grounded data for a draft attempt/);
    assert.doesNotMatch(runtime.agent.instructions, /analyze_invoice|invoiceOverrides/);
  } finally {
    await runtime.close();
  }
});

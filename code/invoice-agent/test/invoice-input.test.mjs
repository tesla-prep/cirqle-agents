import assert from "node:assert/strict";
import test from "node:test";
import {
  attachmentInvoiceSource,
  createAnalyzeInvoiceInput,
} from "../dist/invoice-input.js";

test("includes attachment supplemental text in analyzer input", () => {
  const source = attachmentInvoiceSource(
    {
      attachmentId: "a".repeat(64),
      mediaType: "application/pdf",
      expiresAt: new Date("2026-08-05T20:00:00.000Z"),
    },
    "Account Number: 123456\nRouting Number: 123456789",
  );

  assert.equal(
    source.supplementalText,
    "Account Number: 123456\nRouting Number: 123456789",
  );
  assert.deepEqual(createAnalyzeInvoiceInput({
    inputRevisionId: "revision-1",
    source,
  }), {
    inputRevisionId: "revision-1",
    attachmentId: "a".repeat(64),
    mediaType: "application/pdf",
    supplementalText: "Account Number: 123456\nRouting Number: 123456789",
  });
});

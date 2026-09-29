import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  invoiceLabel,
  invoicePartyLabel,
  paymentRequestStateLabel,
  providerLabel,
} from "../dist/invoice-display.js";
import {
  missingItemList,
  staleDecisionText,
} from "../dist/temporal/payment-notifications.js";

test("finance display helpers produce human-readable invoice context", () => {
  const id = "payment_request_4ae686c10fd3ccffa6878e1728be3b76ec8feff01acfdd74";
  const facts = { invoiceNumber: "INV-123", supplierName: "Acme Ltd" };
  assert.equal(invoiceLabel(id, facts), "Invoice INV-123");
  assert.equal(invoiceLabel(id, {}), "Invoice 1acfdd74");
  assert.equal(invoicePartyLabel(facts, "billing@example.com"), "Acme Ltd");
  assert.equal(invoicePartyLabel({}, "billing@example.com"), "billing@example.com");
  assert.equal(paymentRequestStateLabel("verifying"), "Checking invoice");
  assert.equal(paymentRequestStateLabel("awaiting_finance_review"), "Waiting for your review");
  assert.equal(paymentRequestStateLabel("awaiting_requester"), "Waiting for the sender's reply");
  assert.equal(providerLabel("wise"), "Wise");
});

test("fallback service copy does not expose internal field names or request ids", () => {
  assert.equal(missingItemList(["invoiceDetails"]), "details requested in our last message");
  assert.equal(missingItemList(["futureInternalField"]), "additional invoice details");
  assert.equal(staleDecisionText("Invoice INV-123"),
    "Invoice INV-123 has changed since that message. Your instruction was not applied. Review the latest update and try again.");

  const files = [
    "../src/scheduler-main.ts",
    "../src/outbox-dispatcher.ts",
    "../src/temporal/payment-finance-activities.ts",
    "../src/temporal/payment-projection.ts",
    "../src/temporal/payment-review-activities.ts",
  ];
  const source = files.map(file => readFileSync(new URL(file, import.meta.url), "utf8")).join("\n");
  assert.ok(!/`[^`]*\$\{(?:input|delivery|request)\.paymentRequestId\}/.test(source));
  assert.ok(!source.includes("State: ${view.state}"));
  assert.ok(!source.includes("missingItems.join"));
  assert.ok(!source.includes("Weekly non-payment email summary"));
});

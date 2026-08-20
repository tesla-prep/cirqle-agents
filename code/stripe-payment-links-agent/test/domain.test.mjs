import assert from "node:assert/strict";
import test from "node:test";

import { paymentLinkAgentOutputSchema } from "../dist/domain.js";
import { parseAmountToMinorUnits } from "../dist/money.js";
import { resolvePaymentLinkTurn } from "../dist/request-validation.js";
import { renderPaymentLinkTurnResult } from "../dist/reply-renderer.js";

const currencies = { EUR: 2, JPY: 0 };

test("resolves a complete plain-language request to canonical minor units", () => {
  const result = resolvePaymentLinkTurn({
    currentMessage:
      "Create a link for September bootcamp for 1500 EUR",
    messageId: 41,
    currencies,
    interpretation: {
      productEvidence: "September bootcamp",
      amountEvidence: "1500",
      currencyEvidence: "EUR",
      currency: "EUR",
      ambiguousFields: [],
    },
  });

  assert.equal(result.kind, "complete");
  assert.deepEqual(result.details, {
    product: "September bootcamp",
    amountDecimal: "1500.00",
    amountMinor: 150000,
    currency: "EUR",
  });
  assert.equal(result.draft.firstMessageId, 41);
});

test("retains an incomplete draft and merges a later currency answer", () => {
  const first = resolvePaymentLinkTurn({
    currentMessage: "September bootcamp for 1500",
    messageId: 51,
    currencies,
    interpretation: {
      productEvidence: "September bootcamp",
      amountEvidence: "1500",
      currencyEvidence: null,
      currency: null,
      ambiguousFields: [],
    },
  });
  assert.equal(first.kind, "clarification");
  assert.match(first.message, /provide the currency/i);

  const second = resolvePaymentLinkTurn({
    currentMessage: "EUR",
    messageId: 52,
    currencies,
    draft: first.draft,
    interpretation: {
      productEvidence: null,
      amountEvidence: null,
      currencyEvidence: "EUR",
      currency: "EUR",
      ambiguousFields: [],
    },
  });
  assert.equal(second.kind, "complete");
  assert.equal(second.draft.firstMessageId, 51);
  assert.deepEqual(second.draft.sourceMessageIds, [51, 52]);
});

test("does not accept model evidence absent from the current message", () => {
  const result = resolvePaymentLinkTurn({
    currentMessage: "Create it for 1500 EUR",
    messageId: 61,
    currencies,
    interpretation: {
      productEvidence: "Invented course",
      amountEvidence: "1500",
      currencyEvidence: "EUR",
      currency: "EUR",
      ambiguousFields: [],
    },
  });
  assert.equal(result.kind, "clarification");
  assert.match(result.message, /clarify the product/i);
});

test("treats a single three-digit separator as ambiguous", () => {
  assert.deepEqual(parseAmountToMinorUnits("1,500", 2), {
    kind: "ambiguous",
  });
});

test("supports decimal comma without floating-point arithmetic", () => {
  assert.deepEqual(parseAmountToMinorUnits("1500,50", 2), {
    kind: "valid",
    amountDecimal: "1500.50",
    amountMinor: 150050,
  });
});

test("requires an explicit decimal convention for three-digit separators", () => {
  assert.deepEqual(parseAmountToMinorUnits("1,500", 3, "."), {
    kind: "ambiguous",
  });
  assert.deepEqual(parseAmountToMinorUnits("12.345", 3, "."), {
    kind: "valid",
    amountDecimal: "12.345",
    amountMinor: 12345,
  });
});

test("rejects unsupported precision and non-positive amounts", () => {
  assert.deepEqual(parseAmountToMinorUnits("12.3456", 3), {
    kind: "invalid",
  });
  assert.deepEqual(parseAmountToMinorUnits("0", 2), { kind: "invalid" });
});

test("defaults the only configured currency", () => {
  for (const currentMessage of [
    "Consultation 100",
    "create payment link Consultation 100$",
    "create payment link Consultation $100",
  ]) {
    const result = resolvePaymentLinkTurn({
      currentMessage,
      messageId: 62,
      currencies: { USD: 2 },
      interpretation: {
        productEvidence: "Consultation",
        amountEvidence: "100",
        currencyEvidence: null,
        currency: null,
        ambiguousFields: [],
      },
    });
    assert.equal(result.kind, "complete");
    assert.deepEqual(result.details, {
      product: "Consultation",
      amountDecimal: "100.00",
      amountMinor: 10000,
      currency: "USD",
    });
  }
});

test("accepts a model-grounded natural currency expression", () => {
  const result = resolvePaymentLinkTurn({
    currentMessage: "Побег из Шоушенка 100 баксов",
    messageId: 63,
    currencies: { USD: 2, EUR: 2 },
    interpretation: {
      productEvidence: "Побег из Шоушенка",
      amountEvidence: "100",
      currencyEvidence: "баксов",
      currency: "USD",
      ambiguousFields: [],
    },
  });
  assert.equal(result.kind, "complete");
  assert.deepEqual(result.details, {
    product: "Побег из Шоушенка",
    amountDecimal: "100.00",
    amountMinor: 10000,
    currency: "USD",
  });
});

test("does not default over an explicit unsupported currency", () => {
  const result = resolvePaymentLinkTurn({
    currentMessage: "Consultation 100 евро",
    messageId: 64,
    currencies: { USD: 2 },
    interpretation: {
      productEvidence: "Consultation",
      amountEvidence: "100",
      currencyEvidence: "евро",
      currency: "EUR",
      ambiguousFields: [],
    },
  });
  assert.equal(result.kind, "clarification");
  assert.match(result.message, /clarify the currency/i);
});

test("keeps a bare dollar symbol ambiguous with multiple currencies", () => {
  const result = resolvePaymentLinkTurn({
    currentMessage: "create payment link Consultation $100",
    messageId: 65,
    currencies: { USD: 2, CAD: 2 },
    interpretation: {
      productEvidence: "Consultation",
      amountEvidence: "100",
      currencyEvidence: "$",
      currency: null,
      ambiguousFields: ["currency"],
    },
  });
  assert.equal(result.kind, "clarification");
  assert.match(result.message, /clarify the currency/i);
});

test("agent output schema accepts conversation and payment decisions", () => {
  assert.deepEqual(
    paymentLinkAgentOutputSchema.parse({
      kind: "conversation",
      message: "I can create a payment link from a product, amount, and currency.",
      productEvidence: null,
      amountEvidence: null,
      currencyEvidence: null,
      currency: null,
      ambiguousFields: [],
    }),
    {
      kind: "conversation",
      message: "I can create a payment link from a product, amount, and currency.",
      productEvidence: null,
      amountEvidence: null,
      currencyEvidence: null,
      currency: null,
      ambiguousFields: [],
    },
  );
  assert.equal(
    paymentLinkAgentOutputSchema.parse({
      kind: "payment_link",
      message: null,
      productEvidence: "Consultation",
      amountEvidence: "100",
      currencyEvidence: "USD",
      currency: "USD",
      ambiguousFields: [],
    }).kind,
    "payment_link",
  );
});

test("conversation replies pass through the result renderer", () => {
  assert.equal(
    renderPaymentLinkTurnResult({
      status: "conversation",
      message: "Hello! Tell me what kind of payment link you need.",
    }),
    "Hello! Tell me what kind of payment link you need.",
  );
});

test("failure renderer never fabricates or returns a URL", () => {
  const message = renderPaymentLinkTurnResult({
    status: "failed",
    reason: "unavailable",
  });
  assert.match(message, /No payment link is being returned/);
  assert.doesNotMatch(message, /https?:\/\//);
});

test("operator-required reply identifies the durable operation", () => {
  const message = renderPaymentLinkTurnResult({
    status: "failed",
    reason: "operator_required",
    operationId: "telegram:100:200",
  });
  assert.match(message, /telegram:100:200/);
  assert.match(message, /Check Stripe/);
  assert.doesNotMatch(message, /https?:\/\//);
});

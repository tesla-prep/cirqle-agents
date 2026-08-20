import assert from "node:assert/strict";
import test from "node:test";

import { StripePaymentLinkGateway } from "../dist/stripe-gateway.js";

const command = {
  operationId: "telegram:100:200",
  idempotencyKey: "cirqle-payment-link:100:200",
  details: {
    product: "September bootcamp",
    amountDecimal: "1500.00",
    amountMinor: 150000,
    currency: "EUR",
  },
};

function successfulPort(overrides = {}) {
  const calls = [];
  return {
    calls,
    async verifyContract() {
      calls.push({ kind: "verifyContract" });
    },
    async create(parameters, options) {
      calls.push({ kind: "create", parameters, options });
      return {
        id: "plink_test",
        url: overrides.url ?? "https://buy.stripe.com/test_123",
        metadata: { cirqle_operation_id: command.operationId },
      };
    },
    async list(parameters) {
      calls.push({ kind: "listPaymentLinks", parameters });
      return {
        data: overrides.links ?? [],
        has_more: false,
        object: "list",
        url: "/v1/payment_links",
      };
    },
    async listLineItems(paymentLinkId, parameters) {
      calls.push({ kind: "list", paymentLinkId, parameters });
      return {
        data: [
          {
            quantity: 1,
            price: {
              id: "price_test",
              currency: "eur",
              unit_amount: overrides.amountMinor ?? 150000,
              product: {
                id: "prod_test",
                name: overrides.product ?? "September bootcamp",
                deleted: false,
              },
            },
          },
        ],
        has_more: false,
        object: "list",
        url: "/v1/payment_links/plink_test/line_items",
      };
    },
  };
}

test("creates one inline fixed price with the stable idempotency key", async () => {
  const port = successfulPort();
  const result = await new StripePaymentLinkGateway(port).create(command);

  assert.equal(result.status, "created");
  assert.equal(result.receipt.url, "https://buy.stripe.com/test_123");
  assert.equal(result.receipt.amountMinor, 150000);
  assert.deepEqual(port.calls[0].options, {
    idempotencyKey: "cirqle-payment-link:100:200",
  });
  assert.deepEqual(port.calls[0].parameters.line_items, [
    {
      price_data: {
        currency: "eur",
        product_data: { name: "September bootcamp" },
        unit_amount: 150000,
      },
      quantity: 1,
    },
  ]);
});

test("verifies Stripe access at worker startup without exposing provider errors", async () => {
  const port = successfulPort();
  const gateway = new StripePaymentLinkGateway(port);
  await gateway.verifyContract();
  assert.deepEqual(port.calls, [{ kind: "verifyContract" }]);

  await assert.rejects(
    new StripePaymentLinkGateway({
      async verifyContract() {
        throw new Error("sensitive provider response");
      },
    }).verifyContract(),
    error => {
      assert.equal(error.name, "StripePaymentLinkContractError");
      assert.doesNotMatch(error.message, /sensitive/);
      return true;
    },
  );
});

test("withholds the URL when Stripe line items do not echo the amount", async () => {
  const result = await new StripePaymentLinkGateway(
    successfulPort({ amountMinor: 150001 }),
  ).create(command);
  assert.deepEqual(result, { status: "unknown", reason: "unverified" });
  assert.equal("receipt" in result, false);
});

test("reconciles a persisted operation from Stripe metadata", async () => {
  const port = successfulPort({
    links: [
      {
        id: "plink_test",
        url: "https://buy.stripe.com/test_123",
        metadata: { cirqle_operation_id: command.operationId },
      },
    ],
  });
  const result = await new StripePaymentLinkGateway(port).reconcile(command);

  assert.equal(result.status, "created");
  assert.equal(result.receipt.paymentLinkId, "plink_test");
  assert.deepEqual(port.calls[0], {
    kind: "listPaymentLinks",
    parameters: { limit: 100 },
  });
});

test("withholds a URL that is not hosted by Stripe", async () => {
  const result = await new StripePaymentLinkGateway(
    successfulPort({ url: "https://payments.example.com/not-stripe" }),
  ).create(command);
  assert.deepEqual(result, { status: "unknown", reason: "unverified" });
});

test("keeps the operation unresolved when verification fails after creation", async () => {
  const port = successfulPort();
  port.listLineItems = async () => {
    throw new Error("verification transport failed");
  };
  const result = await new StripePaymentLinkGateway(port).create(command);
  assert.deepEqual(result, { status: "unknown", reason: "unverified" });
  assert.equal("receipt" in result, false);
});

test("treats an unclassified provider error as an unresolved outcome", async () => {
  const port = {
    async create() {
      throw new Error("sensitive provider response");
    },
    async listLineItems() {
      throw new Error("not reached");
    },
  };
  const result = await new StripePaymentLinkGateway(port).create(command);
  assert.deepEqual(result, { status: "unknown", reason: "unverified" });
  assert.doesNotMatch(JSON.stringify(result), /sensitive/);
});

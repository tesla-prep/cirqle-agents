import assert from "node:assert/strict";
import test from "node:test";

import { PaymentLinkOperationService } from "../dist/payment-link-operation.js";
import { TelegramPaymentLinkDeliveryService } from "../dist/telegram-delivery.js";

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

const receipt = {
  operationId: command.operationId,
  paymentLinkId: "plink_test",
  priceId: "price_test",
  productId: "prod_test",
  url: "https://buy.stripe.com/test_123",
  ...command.details,
};

function operationStore() {
  const operations = new Map();
  return {
    operations,
    async withOperationLock(_operationId, operation) {
      return await operation();
    },
    async loadOrCreate(nextCommand, retryUntilMs) {
      if (!operations.has(nextCommand.operationId)) {
        operations.set(nextCommand.operationId, {
          command: nextCommand,
          attempted: false,
          retryUntilMs,
        });
      }
      return operations.get(nextCommand.operationId);
    },
    async recordOutcome(operationId, outcome) {
      operations.get(operationId).outcome = outcome;
    },
    async markAttempted(operationId) {
      operations.get(operationId).attempted = true;
    },
  };
}

test("replays a persisted receipt without calling Stripe twice", async () => {
  const store = operationStore();
  let creates = 0;
  const service = new PaymentLinkOperationService(store, {
    async create() {
      creates += 1;
      return { status: "created", receipt };
    },
    async reconcile() {
      return { status: "not_found" };
    },
  });

  assert.equal((await service.create(command)).status, "created");
  assert.deepEqual(await service.create(command), {
    status: "created",
    receipt,
  });
  assert.equal(creates, 1);
});

test("expires an unknown outcome without making a blind Stripe retry", async () => {
  const store = operationStore();
  let now = 1_000;
  let creates = 0;
  const service = new PaymentLinkOperationService(
    store,
    {
      async create() {
        creates += 1;
        return { status: "unknown", reason: "unverified" };
      },
      async reconcile() {
        return { status: "not_found" };
      },
    },
    () => now,
  );

  assert.equal((await service.create(command)).status, "unknown");
  now += 23 * 60 * 60 * 1_000;
  assert.deepEqual(await service.create(command), {
    status: "failed",
    reason: "operator_required",
  });
  assert.equal(creates, 1);
});

test("reconciles an unknown create from Stripe metadata", async () => {
  const store = operationStore();
  let creates = 0;
  let reconciliations = 0;
  const service = new PaymentLinkOperationService(store, {
    async create() {
      creates += 1;
      return { status: "unknown", reason: "unverified" };
    },
    async reconcile() {
      reconciliations += 1;
      return { status: "created", receipt };
    },
  });

  assert.equal((await service.create(command)).status, "unknown");
  assert.deepEqual(await service.create(command), {
    status: "created",
    receipt,
  });
  assert.equal(creates, 1);
  assert.equal(reconciliations, 1);
});

function deliveryStore() {
  const deliveries = new Map();
  return {
    deliveries,
    async reserve(input) {
      const current = deliveries.get(input.deliveryId);
      if (current?.status === "delivered") return { status: "delivered" };
      if (current?.status === "operator_required") {
        return { status: "operator_required" };
      }
      deliveries.set(input.deliveryId, {
        ...input,
        status: "sending",
        reservationToken: "reservation-1",
      });
      return { status: "send", reservationToken: "reservation-1" };
    },
    async confirm(deliveryId) {
      deliveries.get(deliveryId).status = "delivered";
    },
    async release(deliveryId) {
      deliveries.get(deliveryId).status = "pending";
    },
    async markOperatorRequired(deliveryId) {
      deliveries.get(deliveryId).status = "operator_required";
    },
    async markRejected(deliveryId) {
      deliveries.get(deliveryId).status = "rejected";
    },
  };
}

test("does not send a persisted Telegram delivery twice", async () => {
  const store = deliveryStore();
  let sends = 0;
  const service = new TelegramPaymentLinkDeliveryService(store, {
    async send() {
      sends += 1;
      return 77;
    },
  });
  const input = {
    deliveryId: "telegram:100:200:created",
    chatId: 100,
    replyToMessageId: 200,
    result: { status: "created", receipt },
  };

  assert.deepEqual(await service.deliver(input), { status: "delivered" });
  assert.deepEqual(await service.deliver(input), { status: "delivered" });
  assert.equal(sends, 1);
});

test("durably delivers an MCP agent reply without payment-link rendering", async () => {
  const store = deliveryStore();
  const bodies = [];
  const service = new TelegramPaymentLinkDeliveryService(store, {
    async send(input) {
      bodies.push(input.body);
      return 78;
    },
  });
  const input = {
    deliveryId: "telegram:100:201:stripe-agent:1",
    chatId: 100,
    replyToMessageId: 201,
    body: "Stripe balance: <b>$100.00</b>",
  };

  assert.deepEqual(await service.deliver(input), { status: "delivered" });
  assert.deepEqual(await service.deliver(input), { status: "delivered" });
  assert.deepEqual(bodies, ["Stripe balance: <b>$100.00</b>"]);
});

test("marks a transport-ambiguous Telegram send for operator review", async () => {
  const store = deliveryStore();
  const service = new TelegramPaymentLinkDeliveryService(store, {
    async send() {
      throw new Error("network response was lost");
    },
  });

  assert.deepEqual(
    await service.deliver({
      deliveryId: "telegram:100:200:created",
      chatId: 100,
      replyToMessageId: 200,
      result: { status: "created", receipt },
    }),
    { status: "operator_required" },
  );
});

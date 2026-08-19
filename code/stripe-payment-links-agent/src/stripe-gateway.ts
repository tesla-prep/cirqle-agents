import Stripe from "stripe";

import type { StripePaymentLinksWorkerConfiguration } from "./config.js";
import {
  paymentLinkCreationOutcomeSchema,
  paymentLinkReceiptSchema,
  type PaymentLinkCommand,
  type PaymentLinkCreationOutcome,
} from "./domain.js";

export interface StripePaymentLinkPort {
  verifyContract(): Promise<void>;
  create(
    parameters: Stripe.PaymentLinkCreateParams,
    options: Stripe.RequestOptions,
  ): Promise<Stripe.PaymentLink>;
  listLineItems(
    paymentLinkId: string,
    parameters: Stripe.PaymentLinkListLineItemsParams,
  ): Promise<Stripe.ApiList<Stripe.LineItem>>;
}

class StripePaymentLinkRetryableError extends Error {
  constructor() {
    super("Stripe Payment Link operation can be retried safely.");
    this.name = "StripePaymentLinkRetryableError";
  }
}

export class StripeSdkPaymentLinkPort implements StripePaymentLinkPort {
  private readonly stripe: Stripe;

  constructor(configuration: StripePaymentLinksWorkerConfiguration) {
    this.stripe = new Stripe(configuration.stripeRestrictedKey, {
      maxNetworkRetries: configuration.stripeNetworkRetries,
      timeout: configuration.stripeTimeoutMs,
    });
  }

  async verifyContract(): Promise<void> {
    await Promise.all([
      this.stripe.products.list({ limit: 1 }),
      this.stripe.prices.list({ limit: 1 }),
      this.stripe.paymentLinks.list({ limit: 1 }),
    ]);
  }

  async create(
    parameters: Stripe.PaymentLinkCreateParams,
    options: Stripe.RequestOptions,
  ): Promise<Stripe.PaymentLink> {
    return await this.stripe.paymentLinks.create(parameters, options);
  }

  async listLineItems(
    paymentLinkId: string,
    parameters: Stripe.PaymentLinkListLineItemsParams,
  ): Promise<Stripe.ApiList<Stripe.LineItem>> {
    return await this.stripe.paymentLinks.listLineItems(
      paymentLinkId,
      parameters,
    );
  }
}

function isStripeHostedPaymentLink(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.hostname === "buy.stripe.com" &&
      url.username === "" &&
      url.password === ""
    );
  } catch {
    return false;
  }
}

function productIdentity(
  product: string | Stripe.Product | Stripe.DeletedProduct,
): { id: string; name: string } | undefined {
  if (typeof product === "string" || product.deleted) return undefined;
  return { id: product.id, name: product.name };
}

function isRetryableStripeError(error: object): boolean {
  return (
    error instanceof Stripe.errors.StripeConnectionError ||
    error instanceof Stripe.errors.StripeAPIError
  );
}

function classifiedOutcome(error: object): PaymentLinkCreationOutcome {
  if (
    error instanceof Stripe.errors.StripeAuthenticationError ||
    error instanceof Stripe.errors.StripePermissionError
  ) {
    return { status: "failed", reason: "authentication" };
  }
  if (error instanceof Stripe.errors.StripeInvalidRequestError) {
    return { status: "failed", reason: "invalid_request" };
  }
  if (error instanceof Stripe.errors.StripeRateLimitError) {
    return { status: "failed", reason: "rate_limited" };
  }
  return { status: "unknown", reason: "unverified" };
}

export class StripePaymentLinkGateway {
  constructor(private readonly stripe: StripePaymentLinkPort) {}

  async verifyContract(): Promise<void> {
    try {
      await this.stripe.verifyContract();
    } catch {
      throw new StripePaymentLinkContractError();
    }
  }

  async create(
    command: PaymentLinkCommand,
  ): Promise<PaymentLinkCreationOutcome> {
    let createReturned = false;
    try {
      const link = await this.stripe.create(
        {
          line_items: [
            {
              price_data: {
                currency: command.details.currency.toLowerCase(),
                product_data: { name: command.details.product },
                unit_amount: command.details.amountMinor,
              },
              quantity: 1,
            },
          ],
          metadata: { cirqle_operation_id: command.operationId },
        },
        { idempotencyKey: command.idempotencyKey },
      );
      createReturned = true;
      const lineItems = await this.stripe.listLineItems(link.id, {
        limit: 2,
        expand: ["data.price.product"],
      });
      const lineItem = lineItems.data[0];
      const price = lineItem?.price;
      const product = price ? productIdentity(price.product) : undefined;
      if (
        lineItems.data.length !== 1 ||
        lineItem?.quantity !== 1 ||
        !price ||
        !product ||
        product.name !== command.details.product ||
        price.unit_amount !== command.details.amountMinor ||
        price.currency.toUpperCase() !== command.details.currency ||
        !link.url ||
        !isStripeHostedPaymentLink(link.url)
      ) {
        return { status: "unknown", reason: "unverified" };
      }
      return paymentLinkCreationOutcomeSchema.parse({
        status: "created",
        receipt: paymentLinkReceiptSchema.parse({
          operationId: command.operationId,
          paymentLinkId: link.id,
          priceId: price.id,
          productId: product.id,
          url: link.url,
          ...command.details,
        }),
      });
    } catch (error) {
      if (!(error instanceof Error)) {
        return { status: "unknown", reason: "unverified" };
      }
      if (isRetryableStripeError(error)) {
        throw new StripePaymentLinkRetryableError();
      }
      if (createReturned) {
        return { status: "unknown", reason: "unverified" };
      }
      return paymentLinkCreationOutcomeSchema.parse(
        classifiedOutcome(error),
      );
    }
  }
}

class StripePaymentLinkContractError extends Error {
  constructor() {
    super("Stripe Payment Link capability contract verification failed.");
    this.name = "StripePaymentLinkContractError";
  }
}

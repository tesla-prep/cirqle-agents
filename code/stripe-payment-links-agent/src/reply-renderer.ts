import type {
  PaymentLinkFailureReason,
  PaymentLinkTurnResult,
} from "./domain.js";

const FAILURE_MESSAGES: Readonly<Record<PaymentLinkFailureReason, string>> = {
  authentication: "Stripe access is not configured correctly",
  invalid_request: "Stripe rejected the product or price details",
  rate_limited: "Stripe is temporarily rate limiting requests",
  unavailable: "Stripe did not confirm the operation",
  unverified: "the created Stripe object could not be verified",
};

export function renderPaymentLinkTurnResult(
  result: PaymentLinkTurnResult,
): string {
  if (result.status === "clarification") return result.message;
  if (result.status === "failed") {
    return `I couldn't create the payment link because ${FAILURE_MESSAGES[result.reason]}. No payment link is being returned.`;
  }
  const receipt = result.receipt;
  return [
    "Stripe payment link created:",
    receipt.url,
    "",
    `Product: ${receipt.product}`,
    `Amount: ${receipt.amountDecimal} ${receipt.currency}`,
  ].join("\n");
}

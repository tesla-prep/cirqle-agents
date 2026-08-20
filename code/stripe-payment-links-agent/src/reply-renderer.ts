import type {
  PaymentLinkFailureReason,
  PaymentLinkTurnResult,
} from "./domain.js";

const FAILURE_MESSAGES: Readonly<Record<PaymentLinkFailureReason, string>> = {
  authentication: "Stripe access is not configured correctly",
  invalid_request: "Stripe rejected the product or price details",
  operator_required: "Stripe did not confirm whether it created the link",
  rate_limited: "Stripe is temporarily rate limiting requests",
  unavailable: "Stripe did not confirm the operation",
  unverified: "the created Stripe object could not be verified",
};

export function renderPaymentLinkTurnResult(
  result: PaymentLinkTurnResult,
): string {
  if (
    result.status === "conversation" ||
    result.status === "clarification"
  ) {
    return result.message;
  }
  if (result.status === "failed") {
    if (result.reason === "operator_required") {
      return [
        "Stripe did not confirm whether the payment link was created.",
        `Operation: ${result.operationId ?? "not available"}`,
        "Check Stripe for this operation before submitting the same sale again. No payment link is being returned.",
      ].join("\n");
    }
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

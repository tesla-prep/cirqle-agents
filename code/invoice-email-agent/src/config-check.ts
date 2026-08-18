import {
  InvoiceEmailConfigurationError,
  readInvoiceEmailConfiguration,
} from "./config.js";

try {
  const configuration = readInvoiceEmailConfiguration();
  console.info("Invoice Email Agent configuration is valid.", {
    environment: configuration.environment,
    ingressEnabled: configuration.features.ingress,
    callbacksEnabled: configuration.features.callbacks,
    outboundEnabled: configuration.features.outbound,
  });
} catch (error) {
  console.error(
    error instanceof InvoiceEmailConfigurationError
      ? error.message
      : "Invoice Email Agent configuration is invalid.",
  );
  process.exitCode = 1;
}

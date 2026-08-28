import { assertTemporalConnectionConfiguration } from "@cirqle/orchestration";

import {
  readInvoiceIngressConfiguration,
  readInvoiceWorkerConfiguration,
} from "./config.js";
import { assertPaymentProviderConfiguration } from "./payment-providers/gateway.js";

const target = process.argv[2];

if (target === "ingress") {
  assertTemporalConnectionConfiguration(
    readInvoiceIngressConfiguration().temporal,
  );
} else if (target === "worker") {
  assertTemporalConnectionConfiguration(
    readInvoiceWorkerConfiguration().temporal,
  );
  assertPaymentProviderConfiguration();
} else {
  throw new Error("Expected configuration target: ingress or worker.");
}

console.log(`invoice_${target}_configuration_valid`);

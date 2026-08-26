import { assertTemporalConnectionConfiguration } from "@cirqle/orchestration";

import {
  readInvoiceIngressConfiguration,
  readInvoiceWorkerConfiguration,
} from "./config.js";

const target = process.argv[2];

if (target === "ingress") {
  assertTemporalConnectionConfiguration(
    readInvoiceIngressConfiguration().temporal,
  );
} else if (target === "worker") {
  assertTemporalConnectionConfiguration(
    readInvoiceWorkerConfiguration().temporal,
  );
} else {
  throw new Error("Expected configuration target: ingress or worker.");
}

console.log(`invoice_${target}_configuration_valid`);

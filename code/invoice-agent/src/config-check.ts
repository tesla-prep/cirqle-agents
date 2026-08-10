import { assertTemporalConnectionConfiguration } from "@cirqle/orchestration";

import {
  readInvoiceIngressConfiguration,
  readInvoiceMcpIngressConfiguration,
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
} else if (target === "mcp") {
  assertTemporalConnectionConfiguration(
    readInvoiceMcpIngressConfiguration().temporal,
  );
} else {
  throw new Error("Expected configuration target: ingress, worker, or mcp.");
}

console.log(`invoice_${target}_configuration_valid`);

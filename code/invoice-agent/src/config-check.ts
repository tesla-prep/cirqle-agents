import {
  readInvoiceIngressConfiguration,
  readInvoiceWorkerConfiguration,
} from "./config.js";
import { assertInvoiceTemporalConfiguration } from "./temporal/connection.js";

const target = process.argv[2];

if (target === "ingress") {
  assertInvoiceTemporalConfiguration(readInvoiceIngressConfiguration().temporal);
} else if (target === "worker") {
  assertInvoiceTemporalConfiguration(readInvoiceWorkerConfiguration().temporal);
} else {
  throw new Error("Expected configuration target: ingress or worker.");
}

console.log(`invoice_${target}_configuration_valid`);

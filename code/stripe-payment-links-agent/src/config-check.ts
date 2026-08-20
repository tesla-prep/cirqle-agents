import { assertTemporalConnectionConfiguration } from "@cirqle/orchestration";

import {
  readStripePaymentLinksIngressConfiguration,
  readStripePaymentLinksWorkerConfiguration,
} from "./config.js";

const target = process.argv[2];
if (target === "ingress") {
  assertTemporalConnectionConfiguration(
    readStripePaymentLinksIngressConfiguration().temporal,
  );
} else if (target === "worker") {
  assertTemporalConnectionConfiguration(
    readStripePaymentLinksWorkerConfiguration().temporal,
  );
} else {
  throw new Error("Expected configuration target: ingress or worker.");
}
console.log(`stripe_payment_links_${target}_configuration_valid`);

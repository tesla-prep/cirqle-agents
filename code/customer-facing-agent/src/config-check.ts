import { assertTemporalConnectionConfiguration } from "@cirqle/orchestration";

import { readCustomerFacingConfiguration } from "./config.js";

const configuration = readCustomerFacingConfiguration();
assertTemporalConnectionConfiguration(configuration.temporal);
console.log("Customer-facing agent configuration is valid.");

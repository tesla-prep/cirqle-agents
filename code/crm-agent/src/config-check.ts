import { assertTemporalConnectionConfiguration } from "@cirqle/orchestration";

import { readCrmAgentConfiguration } from "./config.js";

const target = process.argv[2];
if (target !== "ingress" && target !== "worker") {
  throw new Error("Expected configuration target: ingress or worker.");
}
assertTemporalConnectionConfiguration(readCrmAgentConfiguration().temporal);
console.log(`crm_${target}_configuration_valid`);

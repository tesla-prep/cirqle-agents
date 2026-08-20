import assert from "node:assert/strict";
import test from "node:test";

import { hasRequiredStripeMcpTools } from "../dist/stripe-mcp-contract.js";

const requiredTools = [
  "stripe_api_search",
  "stripe_api_details",
  "stripe_api_read",
  "stripe_api_write",
  "search_stripe_documentation",
];

test("accepts the official Stripe API and documentation tool contract", () => {
  assert.equal(
    hasRequiredStripeMcpTools(requiredTools.map(name => ({ name }))),
    true,
  );
});

test("fails closed when a required Stripe MCP tool is unavailable", () => {
  assert.equal(
    hasRequiredStripeMcpTools(
      requiredTools
        .filter(name => name !== "stripe_api_write")
        .map(name => ({ name })),
    ),
    false,
  );
});

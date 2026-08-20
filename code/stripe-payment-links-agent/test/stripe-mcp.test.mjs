import assert from "node:assert/strict";
import test from "node:test";

import {
  requireStripeMcpTools,
  StripeMcpError,
} from "../dist/stripe-mcp.js";

const requiredTools = [
  "stripe_api_search",
  "stripe_api_details",
  "stripe_api_read",
  "stripe_api_write",
  "search_stripe_documentation",
];

test("accepts the official Stripe API and documentation tool contract", () => {
  assert.doesNotThrow(() =>
    requireStripeMcpTools(requiredTools.map(name => ({ name }))),
  );
});

test("fails closed when a required Stripe MCP tool is unavailable", () => {
  assert.throws(
    () =>
      requireStripeMcpTools(
        requiredTools
          .filter(name => name !== "stripe_api_write")
          .map(name => ({ name })),
      ),
    error => {
      assert.ok(error instanceof StripeMcpError);
      assert.equal(error.code, "tool_missing");
      return true;
    },
  );
});

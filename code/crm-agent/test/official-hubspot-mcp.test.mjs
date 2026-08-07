import assert from "node:assert/strict";
import test from "node:test";

import { fitOfficialHubSpotToolForModel } from "../dist/official-hubspot-mcp.js";

const inputSchema = {
  type: "object",
  properties: { query: { type: "string" } },
  required: ["query"],
  additionalProperties: false,
};

test("preserves an official tool whose description fits the model gateway", () => {
  const tool = {
    name: "search_crm",
    description: "Search CRM records.",
    inputSchema,
  };

  assert.equal(fitOfficialHubSpotToolForModel(tool), tool);
});

test("bounds only an oversized model-facing tool description", () => {
  const tool = {
    name: "get_user_details",
    description: "d".repeat(4_500),
    inputSchema,
  };

  const actual = fitOfficialHubSpotToolForModel(tool);

  assert.equal(actual.name, tool.name);
  assert.equal(actual.description, tool.description.slice(0, 4_096));
  assert.equal(actual.inputSchema, tool.inputSchema);
});

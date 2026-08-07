import assert from "node:assert/strict";
import test from "node:test";

import { requireBoundHubSpotToolArguments } from "../dist/hubspot-mcp.js";

const outcome = {
  schemaVersion: "1",
  outcomeId: "outcome-42",
  producer: "sales-agent",
  customer: { email: "customer@example.com" },
  properties: { lifecycle_stage: "customer" },
};

test("accepts the exact approved-agent outcome", () => {
  const actual = requireBoundHubSpotToolArguments(
    {
      source: "approved_agent",
      expectedOutcomeId: outcome.outcomeId,
      expectedProducer: outcome.producer,
      expectedOutcome: outcome,
    },
    JSON.stringify(outcome),
  );

  assert.deepEqual(actual, outcome);
});

test("rejects a model-authored change to an approved-agent outcome", () => {
  assert.throws(
    () =>
      requireBoundHubSpotToolArguments(
        {
          source: "approved_agent",
          expectedOutcomeId: outcome.outcomeId,
          expectedProducer: outcome.producer,
          expectedOutcome: outcome,
        },
        { ...outcome, properties: { lifecycle_stage: "lead" } },
      ),
    /binding/,
  );
});

test("rejects a different producer or outcome id", () => {
  const state = {
    source: "telegram",
    expectedOutcomeId: outcome.outcomeId,
    expectedProducer: "telegram-user-7",
  };

  assert.throws(
    () =>
      requireBoundHubSpotToolArguments(state, {
        ...outcome,
        producer: "telegram-user-8",
      }),
    /binding/,
  );
  assert.throws(
    () =>
      requireBoundHubSpotToolArguments(state, {
        ...outcome,
        outcomeId: "outcome-43",
        producer: state.expectedProducer,
      }),
    /binding/,
  );
});

test("rejects the custom outcome tool outside the approved-agent path", () => {
  const telegramOutcome = {
    ...outcome,
    producer: "telegram-user-7",
    properties: { notes: "Call next Tuesday" },
  };

  assert.throws(
    () =>
      requireBoundHubSpotToolArguments(
        {
          source: "telegram",
          expectedOutcomeId: outcome.outcomeId,
          expectedProducer: telegramOutcome.producer,
        },
        telegramOutcome,
      ),
    /binding/,
  );
});

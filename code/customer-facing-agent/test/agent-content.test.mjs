import assert from "node:assert/strict";
import test from "node:test";

import {
  readSalesConfiguration,
  readSupportConfiguration,
} from "../dist/agent-content.js";
import { sourcesFrom } from "../dist/destination-turn.js";

function snapshot(namespace, slot, payload) {
  return {
    schemaVersion: "1",
    namespace,
    snapshotId: `${namespace}-v1`,
    resolvedAt: "2026-08-19T10:00:00.000Z",
    versions: [{
      slot,
      versionId: `${slot}-v1`,
      versionNumber: 1,
      contentHash: "a".repeat(64),
      payload,
    }],
  };
}

test("runtime reads deterministic Sales rules compiled from Markdown", () => {
  const configuration = readSalesConfiguration(snapshot(
    "sales",
    "sales_configuration",
    {
      text: "## Qualification fields\n- start month",
      compiled: {
        qualificationFields: ["start month"],
        requiredQualificationFields: ["start month"],
        conversionGoals: [{ id: "consultation requested" }],
        recoveryPolicy: {
          chatDelayMinutes: 60,
          emailDelayMinutes: 1_440,
          maximumNudges: 1,
        },
      },
    },
  ));

  assert.deepEqual(configuration, {
    qualificationFields: ["start month"],
    requiredQualificationFields: ["start month"],
    conversionGoalIds: ["consultation requested"],
    recoveryPolicy: { chatDelayMinutes: 60, emailDelayMinutes: 1_440 },
  });
});

test("runtime reads Support handoff triggers compiled from Markdown", () => {
  const configuration = readSupportConfiguration(snapshot(
    "customer_support",
    "question_funnel_configuration",
    {
      text: "## Diagnostic questions\n- What happened?\n\n## Human handoff triggers\n- Refund",
      compiled: {
        diagnosticQuestions: ["What happened?"],
        handoffTriggers: ["Refund"],
      },
    },
  ));

  assert.deepEqual(configuration, { handoffTriggers: ["refund"] });
});

test("trusted Agent Content sources expose Markdown instead of its storage envelope", () => {
  const sources = sourcesFrom(
    snapshot("sales", "approved_qa", {
      text: "## Pricing\n\nTuition is 100 USD.",
      compiled: { ignored: true },
    }),
    {
      resourceVersion: "guidelines-v1",
      brandVoiceRules: [],
      prohibitedBehaviours: [],
      channelRules: {},
    },
  );

  assert.equal(sources[0].text, "## Pricing\n\nTuition is 100 USD.");
  assert.equal(sources[0].text.includes("compiled"), false);
});

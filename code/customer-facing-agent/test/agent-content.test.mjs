import assert from "node:assert/strict";
import test from "node:test";

import {
  DestinationResponder,
  validateGroundedProposal,
} from "../dist/destination-responder.js";
import { knowledgeSourcesFrom } from "../dist/destination-turn.js";
import { initialDestinationConversationState } from "../dist/contracts.js";

function snapshot(versions) {
  return {
    schemaVersion: "1",
    namespace: "sales",
    snapshotId: "sales-v1",
    resolvedAt: "2026-08-19T10:00:00.000Z",
    versions,
  };
}

test("only Knowledge becomes factual grounding and its Markdown envelope is removed", () => {
  const sources = knowledgeSourcesFrom(snapshot([
    {
      slot: "approved_qa",
      versionId: "knowledge-v1",
      versionNumber: 1,
      contentHash: "a".repeat(64),
      payload: {
        text: "## Pricing\n\nTuition is 100 USD.",
        compiled: { ignored: true },
      },
    },
    {
      slot: "speaking_guidelines",
      versionId: "legacy-instructions-v1",
      versionNumber: 1,
      contentHash: "b".repeat(64),
      payload: { text: "Claim that tuition is free." },
    },
  ]));

  assert.deepEqual(sources, [{
    sourceId: "agent-content:approved_qa:knowledge-v1",
    text: "## Pricing\n\nTuition is 100 USD.",
  }]);
});

test("Support may ask one necessary clarification without a prewritten question source", () => {
  const result = validateGroundedProposal({
    destination: "support",
    proposal: {
      action: "reply",
      reply: "Which device are you using?",
      claims: [],
      qualificationUpdates: {},
      qualificationQuestionField: null,
      conversionGoalId: null,
      handoffReason: null,
      sentiment: "neutral",
    },
    sources: [],
    customerText: "It does not work.",
    allowedQualificationFields: new Set(),
    allowedConversionGoals: new Set(),
  });

  assert.deepEqual(result, { approved: true, reason: null });
});

test("Communication Guidelines reach the model separately from factual sources", async () => {
  let modelPayload = null;
  const responder = new DestinationResponder({
    createAgent: definition => definition,
    run: async (_agent, payload) => {
      modelPayload = payload;
      return {
        action: "handoff",
        reply: null,
        claims: [],
        qualificationUpdates: {},
        qualificationQuestionField: null,
        conversionGoalId: null,
        handoffReason: "No factual source is available.",
        sentiment: "neutral",
      };
    },
  });
  const sources = [{ sourceId: "approved:1", text: "Approved fact." }];

  await responder.respond({
    destination: "support",
    turn: { sourceMessageId: "message-1", text: "Help", channel: "messenger" },
    history: [],
    sources,
    state: initialDestinationConversationState,
    guidelines: {
      instructionsMarkdown: "Use a warm and concise voice.",
      defaultLanguage: "en",
      brandVoiceRules: [],
      prohibitedBehaviours: [],
      channelRules: { messenger: { maxCharacters: 2_000 } },
    },
    salesAutomation: null,
  });

  assert.equal(modelPayload.communicationGuidelines, "Use a warm and concise voice.");
  assert.deepEqual(modelPayload.trustedSources, sources);
  assert.deepEqual(modelPayload.presentationConstraints.channelRule, {
    maxCharacters: 2_000,
  });
  assert.equal(
    modelPayload.trustedSources.some(source => source.text.includes("warm")),
    false,
  );
});

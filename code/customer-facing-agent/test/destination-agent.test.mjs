import assert from "node:assert/strict";
import test from "node:test";

import { DestinationAgent } from "../dist/destination-agent.js";
import { validateGroundedProposal } from "../dist/destination-responder.js";
import { initialDestinationConversationState } from "../dist/contracts.js";

const source = {
  sourceId: "agent-content:offering_context:v1",
  text: "Tuition is 100 USD. start_month",
};

function proposal(overrides = {}) {
  return {
    action: "reply",
    reply: "Tuition is 100 USD. What start month works for you?",
    claims: [
      {
        text: "Tuition is 100 USD.",
        sourceId: source.sourceId,
        quote: "Tuition is 100 USD.",
      },
      {
        text: "What start month works for you?",
        sourceId: source.sourceId,
        quote: "start_month",
      },
    ],
    qualificationUpdates: {},
    qualificationQuestionField: "start_month",
    conversionGoalId: null,
    handoffReason: null,
    sentiment: "neutral",
    ...overrides,
  };
}

test("Sales replies require exact source evidence and cannot claim forbidden actions", () => {
  const base = {
    destination: "sales",
    sources: [source],
    customerText: "October",
    allowedQualificationFields: new Set(["start_month"]),
    allowedConversionGoals: new Set(["book_call"]),
    deescalationRequired: false,
  };
  assert.equal(
    validateGroundedProposal({ ...base, proposal: proposal() }).approved,
    true,
  );
  assert.equal(
    validateGroundedProposal({
      ...base,
      proposal: proposal({
        claims: [{ ...proposal().claims[0], quote: "invented price" }],
      }),
    }).approved,
    false,
  );
  assert.equal(
    validateGroundedProposal({
      ...base,
      proposal: proposal({ reply: "We have enrolled you." }),
    }).approved,
    false,
  );
});

const guidelines = {
  resourceId: "0f260cd7-17a6-4f1b-9f26-e780035820e7",
  resourceVersion: "guidelines-v1",
  loadedAt: "2026-08-18T10:00:00.000Z",
  defaultLanguage: "en",
  brandVoiceRules: [
    { ruleId: "voice.clear", instruction: "Be clear", prohibitedPhrases: [] },
  ],
  prohibitedBehaviours: [
    { ruleId: "safety.no_secrets", instruction: "No secrets", prohibitedPhrases: ["password is"] },
  ],
  channelRules: Object.fromEntries(
    ["instagram", "messenger", "whatsapp", "sms", "email", "telegram"].map(channel => [
      channel,
      {
        maxCharacters: 2_000,
        maxLines: 20,
        emojiPolicy: "none",
        requiresGreeting: false,
        requiresSignoff: false,
      },
    ]),
  ),
};

const content = {
  schemaVersion: "1",
  namespace: "customer_support",
  snapshotId: "support-snapshot-v1",
  resolvedAt: "2026-08-18T10:00:00.000Z",
  versions: [
    {
      slot: "wording_guidelines",
      versionId: "wording-v1",
      versionNumber: 1,
      contentHash: "a".repeat(64),
      payload: { text: "Be concise." },
    },
    {
      slot: "approved_qa",
      versionId: "qa-v1",
      versionNumber: 1,
      contentHash: "b".repeat(64),
      payload: {
        entries: [
          { id: "reset", question: "Where is reset?", answer: "The reset link is in Settings." },
        ],
      },
    },
    {
      slot: "question_funnel_configuration",
      versionId: "funnel-v1",
      versionNumber: 1,
      contentHash: "c".repeat(64),
      payload: {
        tiers: [{ id: "device", question: "Which device are you using?", priority: 1 }],
        handoffTopics: [
          { id: "account", route: "general_support", triggers: ["change my account"] },
        ],
      },
    },
  ],
};

const firstTurn = {
  kind: "customer_message",
  eventId: "support-1",
  contactId: 42,
  occurredAt: "2026-08-18T10:00:00.000Z",
  providerOwner: "support",
  policy: {
    chatGenerationIdleMs: 1_800_000,
    humanTakeoverIdleMs: 1_800_000,
    receptionEnabled: true,
    salesEnabled: true,
    supportEnabled: true,
  },
  turnId: "42:100",
  sourceMessageId: "100",
  providerChannelId: 9,
  channel: "messenger",
  threadKey: "messenger:9:42",
  contentType: "text",
  text: "I cannot find the reset link.",
  customerUsedEmoji: false,
  emailReplyToMessageId: null,
  identifiers: { email: "parent@example.com", phone: null, crmIdentity: null },
};

test("Support never searches customer knowledge until identity is confirmed", async () => {
  let bindingWrites = 0;
  let searches = 0;
  const capabilities = {
    getAgentContentSnapshot: async () => content,
    getCommunicationGuidelines: async () => guidelines,
    getCustomerRecord: async () => ({
      outcome: "matched",
      status: "enrolled",
      sourceVersion: "hubspot:contact-1:v3",
      record: {
        source: "hubspot",
        recordId: "contact-1",
        lifecycleStage: "customer",
        profile: { email: "parent@example.com" },
      },
    }),
    recordCustomerIdentityBinding: async () => {
      bindingWrites += 1;
    },
    searchCustomerKnowledge: async () => {
      searches += 1;
      return { snapshotId: "gbrain-snapshot-v1", results: [] };
    },
  };
  const responder = {
    respond: async () => ({
      action: "reply",
      reply: "The reset link is in Settings.",
      claims: [
        {
          text: "The reset link is in Settings.",
          sourceId: "agent-content:approved_qa:qa-v1",
          quote: "The reset link is in Settings.",
        },
      ],
      qualificationUpdates: {},
      qualificationQuestionField: null,
      conversionGoalId: null,
      handoffReason: null,
      sentiment: "neutral",
    }),
  };
  const configuration = {
    guidelinesResourceId: guidelines.resourceId,
    limits: { guidelinesMaxAgeMs: 300_000 },
  };
  const agent = new DestinationAgent(configuration, capabilities, responder);
  const challenged = await agent.prepare({
    destination: "support",
    conversationGenerationId: "generation:support-1",
    turn: firstTurn,
    history: [],
    state: initialDestinationConversationState,
    evaluatedAt: "2026-08-18T10:01:00.000Z",
  });
  assert.equal(challenged.plan.status, "reply");
  assert.equal(challenged.plan.reason, "identity_confirmation");
  assert.equal(bindingWrites, 0);
  assert.equal(searches, 0);

  const confirmed = await agent.prepare({
    destination: "support",
    conversationGenerationId: "generation:support-1",
    turn: {
      ...firstTurn,
      eventId: "support-2",
      turnId: "42:101",
      sourceMessageId: "101",
      text: "parent@example.com",
    },
    history: [],
    state: challenged.state,
    evaluatedAt: "2026-08-18T10:02:00.000Z",
  });
  assert.equal(confirmed.plan.status, "reply");
  assert.equal(confirmed.plan.reason, "grounded_answer");
  assert.equal(bindingWrites, 1);
  assert.equal(searches, 1);
  assert.equal(
    confirmed.state.support.identityBinding.customerRecordId,
    "contact-1",
  );
});

test("negative Support sentiment is latched and handed off before identity or G-Brain reads", async () => {
  let recordReads = 0;
  let searches = 0;
  let modelCalls = 0;
  const agent = new DestinationAgent(
    {
      guidelinesResourceId: guidelines.resourceId,
      limits: { guidelinesMaxAgeMs: 300_000 },
    },
    {
      getAgentContentSnapshot: async () => content,
      getCommunicationGuidelines: async () => guidelines,
      getCustomerRecord: async () => {
        recordReads += 1;
        throw new Error("identity must not be read");
      },
      searchCustomerKnowledge: async () => {
        searches += 1;
        throw new Error("knowledge must not be read");
      },
    },
    {
      respond: async () => {
        modelCalls += 1;
        throw new Error("model must not be called");
      },
    },
  );
  const result = await agent.prepare({
    destination: "support",
    conversationGenerationId: "generation:support-negative",
    turn: {
      ...firstTurn,
      eventId: "support-negative",
      turnId: "42:negative",
      sourceMessageId: "110",
      text: "This is unacceptable and still broken.",
    },
    history: [],
    state: initialDestinationConversationState,
    evaluatedAt: "2026-08-18T10:01:00.000Z",
  });
  assert.equal(result.plan.status, "handoff");
  assert.equal(result.plan.reason, "negative_or_uncertain_sentiment");
  assert.ok(result.plan.acknowledgement?.text.includes("sorry"));
  assert.equal(result.state.support.deescalationLatched, true);
  assert.equal(recordReads, 0);
  assert.equal(searches, 0);
  assert.equal(modelCalls, 0);
});

test("Support confirmation must resolve to the same exact CRM record", async () => {
  let recordReads = 0;
  let searches = 0;
  const capabilities = {
    getAgentContentSnapshot: async () => content,
    getCommunicationGuidelines: async () => guidelines,
    getCustomerRecord: async () => {
      recordReads += 1;
      return {
        outcome: "matched",
        status: "enrolled",
        sourceVersion: `hubspot:contact-${recordReads}:v1`,
        record: {
          source: "hubspot",
          recordId: `contact-${recordReads}`,
          lifecycleStage: "customer",
          profile: { email: "parent@example.com" },
        },
      };
    },
    searchCustomerKnowledge: async () => {
      searches += 1;
      return { snapshotId: "gbrain-snapshot-v1", results: [] };
    },
  };
  const agent = new DestinationAgent(
    {
      guidelinesResourceId: guidelines.resourceId,
      limits: { guidelinesMaxAgeMs: 300_000 },
    },
    capabilities,
    { respond: async () => proposal() },
  );
  const challenged = await agent.prepare({
    destination: "support",
    conversationGenerationId: "generation:support-mismatch",
    turn: firstTurn,
    history: [],
    state: initialDestinationConversationState,
    evaluatedAt: "2026-08-18T10:01:00.000Z",
  });
  const result = await agent.prepare({
    destination: "support",
    conversationGenerationId: "generation:support-mismatch",
    turn: {
      ...firstTurn,
      eventId: "support-mismatch-2",
      turnId: "42:mismatch-2",
      sourceMessageId: "111",
      text: "parent@example.com",
    },
    history: [],
    state: challenged.state,
    evaluatedAt: "2026-08-18T10:02:00.000Z",
  });
  assert.equal(result.plan.status, "handoff");
  assert.equal(result.plan.reason, "identity_unavailable");
  assert.equal(searches, 0);
});

test("Sales qualification keeps source provenance and schedules only one grounded nudge", async () => {
  const salesContent = {
    schemaVersion: "1",
    namespace: "sales",
    snapshotId: "sales-snapshot-v1",
    resolvedAt: "2026-08-18T10:00:00.000Z",
    versions: [
      {
        slot: "speaking_guidelines",
        versionId: "sales-speaking-v1",
        versionNumber: 1,
        contentHash: "a".repeat(64),
        payload: { text: "Be helpful." },
      },
      {
        slot: "offering_context",
        versionId: "sales-offering-v1",
        versionNumber: 1,
        contentHash: "b".repeat(64),
        payload: { facts: [{ id: "tuition", topic: "price", value: "Tuition is 100 USD." }] },
      },
      {
        slot: "approved_qa",
        versionId: "sales-qa-v1",
        versionNumber: 1,
        contentHash: "c".repeat(64),
        payload: { entries: [{ id: "price", question: "Price?", answer: "Tuition is 100 USD." }] },
      },
      {
        slot: "sales_configuration",
        versionId: "sales-config-v1",
        versionNumber: 1,
        contentHash: "d".repeat(64),
        payload: {
          qualificationFields: ["start_month"],
          requiredQualificationFields: ["start_month"],
          conversionGoals: [{ id: "book_call", label: "Book a call" }],
          recoveryPolicy: { chatDelayMinutes: 60, emailDelayMinutes: 1440, maximumNudges: 1 },
        },
      },
    ],
  };
  let salesCalls = 0;
  const agent = new DestinationAgent(
    {
      guidelinesResourceId: guidelines.resourceId,
      limits: { guidelinesMaxAgeMs: 300_000 },
    },
    {
      getAgentContentSnapshot: async () => salesContent,
      getCommunicationGuidelines: async () => guidelines,
    },
    {
      respond: async () => {
        salesCalls += 1;
        return salesCalls === 1
          ? proposal({
              reply: "Tuition is 100 USD. Would you like to book a call?",
              claims: [
                {
                  text: "Tuition is 100 USD.",
                  sourceId: "agent-content:offering_context:sales-offering-v1",
                  quote: "Tuition is 100 USD.",
                },
                {
                  text: "Would you like to book a call?",
                  sourceId: "agent-content:sales_configuration:sales-config-v1",
                  quote: "Book a call",
                },
              ],
              qualificationUpdates: { start_month: "October" },
              qualificationQuestionField: null,
              conversionGoalId: "book_call",
            })
          : proposal({
              reply: "What start month works for you?",
              claims: [
                {
                  text: "What start month works for you?",
                  sourceId: "agent-content:sales_configuration:sales-config-v1",
                  quote: "start_month",
                },
              ],
            });
      },
    },
  );
  const result = await agent.prepare({
    destination: "sales",
    conversationGenerationId: "generation:sales-1",
    turn: {
      ...firstTurn,
      providerOwner: "sales",
      eventId: "sales-1",
      turnId: "42:sales-1",
      sourceMessageId: "120",
      text: "October",
    },
    history: [],
    state: initialDestinationConversationState,
    evaluatedAt: "2026-08-18T10:01:00.000Z",
  });
  assert.equal(result.plan.status, "reply");
  assert.equal(result.state.sales.selectedGoalId, "book_call");
  assert.deepEqual(result.state.sales.qualification.start_month, {
    value: "October",
    sourceMessageId: "120",
    capturedAt: "2026-08-18T10:01:00.000Z",
  });
  assert.equal(result.plan.recoveryNudge?.dueAt, "2026-08-18T11:01:00.000Z");

  const repeatedQuestion = await agent.prepare({
    destination: "sales",
    conversationGenerationId: "generation:sales-1",
    turn: {
      ...firstTurn,
      providerOwner: "sales",
      eventId: "sales-2",
      turnId: "42:sales-2",
      sourceMessageId: "121",
      text: "Anything else?",
    },
    history: [],
    state: result.state,
    evaluatedAt: "2026-08-18T10:02:00.000Z",
  });
  assert.equal(repeatedQuestion.plan.status, "handoff");
  assert.equal(repeatedQuestion.plan.reason, "policy_requires_human");
});

import assert from "node:assert/strict";
import test from "node:test";

import { DestinationAgent } from "../dist/destination-agent.js";
import {
  DestinationResponder,
  validateGroundedProposal,
} from "../dist/destination-responder.js";
import { initialDestinationConversationState } from "../dist/contracts.js";
import { salesAutomationFromContent } from "../dist/sales-conversion-goals.js";

const source = {
  sourceId: "agent-content:approved_qa:v1",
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

test("Destination responders receive the reply and handoff field contract", () => {
  const instructions = [];
  new DestinationResponder({
    createAgent: input => {
      instructions.push(input.instructions);
      return input;
    },
  });

  assert.equal(instructions.length, 3);
  assert.match(instructions[0], /Interpret meaning and conversational context/);
  for (const value of instructions.slice(1)) {
    assert.match(
      value,
      /For action "reply", reply must be\s+non-null and handoffReason must be null\./,
    );
    assert.match(
      value,
      /For action "handoff", reply must be\s+null and handoffReason must be non-null\./,
    );
  }
});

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

test("legacy published Sales goals remain readable without restoring old admin controls", () => {
  const configured = salesAutomationFromContent(
    {
      schemaVersion: "1",
      namespace: "sales",
      snapshotId: "legacy-sales-v1",
      resolvedAt: "2026-08-18T10:00:00.000Z",
      versions: [{
        slot: "sales_configuration",
        versionId: "legacy-sales-configuration-v1",
        versionNumber: 1,
        contentHash: "a".repeat(64),
        payload: {
          compiled: {
            qualificationFields: ["old_admin_field"],
            recoveryPolicy: { chatDelayMinutes: 5 },
            conversionGoals: [{ id: "book_call" }],
          },
        },
      }],
    },
    {
      qualificationFields: ["deployment_field"],
      requiredQualificationFields: [],
      conversionGoals: [],
      recoveryPolicy: { chatDelayMinutes: 60, emailDelayMinutes: 1_440 },
    },
  );

  assert.deepEqual(configured.qualificationFields, ["deployment_field"]);
  assert.equal(configured.recoveryPolicy.chatDelayMinutes, 60);
  assert.deepEqual(configured.conversionGoals, [{
    id: "book_call",
    name: "book_call",
    enabled: true,
    eligibility: "A sales manager should review this outcome.",
    requiredQualificationFields: [],
  }]);
});

const guidelines = {
  resourceId: "0f260cd7-17a6-4f1b-9f26-e780035820e7",
  resourceVersion: "guidelines-v1",
  loadedAt: "2026-08-18T10:00:00.000Z",
  instructionsMarkdown: "Use clear, calm language.",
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
  versions: [],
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

test("Support can answer from Customer DB when GBrain is unavailable", async () => {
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
        profile: {
          email: "parent@example.com",
          support_note: "The reset link is in Settings.",
        },
      },
    }),
    recordCustomerIdentityBinding: async () => {
      bindingWrites += 1;
    },
    searchCustomerKnowledge: async () => {
      searches += 1;
      throw new Error("GBrain is unavailable");
    },
  };
  const responder = {
    assessHandoff: async () => ({
      action: "continue",
      reason: null,
      summaryEnglish: null,
    }),
    respond: async () => ({
      action: "reply",
      reply: "The reset link is in Settings.",
      claims: [
        {
          text: "The reset link is in Settings.",
          sourceId: "customer-record:hubspot:contact-1:v3",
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
  const answered = await agent.prepare({
    destination: "support",
    conversationGenerationId: "generation:support-1",
    turn: firstTurn,
    history: [],
    state: initialDestinationConversationState,
    evaluatedAt: "2026-08-18T10:01:00.000Z",
  });
  assert.equal(answered.plan.status, "reply");
  assert.equal(answered.plan.reason, "grounded_answer");
  assert.equal(bindingWrites, 1);
  assert.equal(searches, 1);
  assert.equal(
    answered.state.support.identityBinding.customerRecordId,
    "contact-1",
  );
});

test("Support can answer from GBrain when an active Customer DB refresh fails", async () => {
  const binding = {
    conversationGenerationId: "generation:support-gbrain",
    providerContactReference: "42",
    customerRecordId: "contact-1",
    sourceVersion: "hubspot:contact-1:v1",
    confirmedAt: "2026-08-18T10:00:00.000Z",
  };
  const agent = new DestinationAgent(
    {
      guidelinesResourceId: guidelines.resourceId,
      limits: { guidelinesMaxAgeMs: 300_000 },
    },
    {
      getAgentContentSnapshot: async () => content,
      getCommunicationGuidelines: async () => guidelines,
      getCustomerRecord: async () => {
        throw new Error("Customer DB refresh is unavailable");
      },
      recordCustomerIdentityBinding: async () => undefined,
      searchCustomerKnowledge: async () => ({
        snapshotId: "gbrain-snapshot-v2",
        results: [{
          sourceId: "reset-guide",
          contentHash: "d".repeat(64),
          text: "The reset link is in Settings.",
          updatedAt: null,
        }],
      }),
    },
    {
      assessHandoff: async () => ({
        action: "continue",
        reason: null,
        summaryEnglish: null,
      }),
      respond: async () => ({
        action: "reply",
        reply: "The reset link is in Settings.",
        claims: [{
          text: "The reset link is in Settings.",
          sourceId: `gbrain:gbrain-snapshot-v2:reset-guide:${"d".repeat(64)}`,
          quote: "The reset link is in Settings.",
        }],
        qualificationUpdates: {},
        qualificationQuestionField: null,
        conversionGoalId: null,
        handoffReason: null,
        sentiment: "neutral",
      }),
    },
  );
  const result = await agent.prepare({
    destination: "support",
    conversationGenerationId: binding.conversationGenerationId,
    turn: firstTurn,
    history: [],
    state: {
      ...initialDestinationConversationState,
      support: {
        ...initialDestinationConversationState.support,
        identityBinding: binding,
      },
    },
    evaluatedAt: "2026-08-18T10:01:00.000Z",
  });

  assert.equal(result.plan.status, "reply");
  assert.equal(result.plan.reason, "grounded_answer");
});

test("Support records a diagnostic question and rejects the same step twice", async () => {
  const diagnosticContent = {
    ...content,
    snapshotId: "support-diagnostics-v1",
    versions: [{
      slot: "approved_qa",
      versionId: "support-diagnostics-knowledge-v1",
      versionNumber: 1,
      contentHash: "f".repeat(64),
      payload: {
        text: "Diagnostic steps:\n1. Does the reset email appear in your spam folder?\n2. Is the account email correct?",
      },
    }],
  };
  const agent = new DestinationAgent(
    {
      guidelinesResourceId: guidelines.resourceId,
      limits: { guidelinesMaxAgeMs: 300_000 },
    },
    {
      getAgentContentSnapshot: async () => diagnosticContent,
      getCommunicationGuidelines: async () => guidelines,
      getCustomerRecord: async () => ({
        outcome: "matched",
        status: "enrolled",
        sourceVersion: "hubspot:contact-1:v1",
        record: {
          source: "hubspot",
          recordId: "contact-1",
          lifecycleStage: "customer",
          profile: { email: "parent@example.com" },
        },
      }),
      recordCustomerIdentityBinding: async () => undefined,
      searchCustomerKnowledge: async () => ({
        snapshotId: "gbrain-empty",
        results: [],
      }),
    },
    {
      assessHandoff: async () => ({
        action: "continue",
        reason: null,
        summaryEnglish: null,
      }),
      respond: async input => {
        assert.match(input.sources[0].text, /Diagnostic steps/);
        return {
          action: "reply",
          reply: "Does the reset email appear in your spam folder?",
          claims: [],
          qualificationUpdates: {},
          qualificationQuestionField: null,
          conversionGoalId: null,
          handoffReason: null,
          sentiment: "neutral",
        };
      },
    },
  );
  const first = await agent.prepare({
    destination: "support",
    conversationGenerationId: "generation:support-diagnostics",
    turn: firstTurn,
    history: [],
    state: initialDestinationConversationState,
    evaluatedAt: "2026-08-18T10:01:00.000Z",
  });
  assert.deepEqual(first.state.support.diagnosticQuestionsAsked, [
    "Does the reset email appear in your spam folder?",
  ]);

  const repeated = await agent.prepare({
    destination: "support",
    conversationGenerationId: "generation:support-diagnostics",
    turn: {
      ...firstTurn,
      eventId: "support-diagnostic-2",
      turnId: "42:diagnostic-2",
      sourceMessageId: "112",
      text: "I am not sure.",
    },
    history: [],
    state: first.state,
    evaluatedAt: "2026-08-18T10:02:00.000Z",
  });
  assert.equal(repeated.plan.status, "handoff");
  assert.equal(repeated.plan.reason, "grounding_failed");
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
      assessHandoff: async () => ({
        action: "handoff",
        reason: "negative_or_uncertain_sentiment",
        summaryEnglish: "The customer reports an unresolved issue and is upset.",
      }),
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
  assert.match(result.plan.handoffContext, /unresolved issue/);
  assert.equal(result.state.support.deescalationLatched, true);
  assert.equal(recordReads, 0);
  assert.equal(searches, 0);
  assert.equal(modelCalls, 0);
});

test("Support keeps an unmatched email challenge and resumes the original request", async () => {
  let recordReads = 0;
  let searches = 0;
  const emailTurn = {
    ...firstTurn,
    channel: "email",
    threadKey: "email:9:42:reset-thread",
    emailReplyToMessageId: 100,
  };
  const capabilities = {
    getAgentContentSnapshot: async () => content,
    getCommunicationGuidelines: async () => guidelines,
    getCustomerRecord: async () => {
      recordReads += 1;
      return recordReads === 1
        ? { outcome: "no_match", sourceVersion: "hubspot:v1" }
        : {
            outcome: "matched",
            status: "enrolled",
            sourceVersion: "hubspot:contact-1:v2",
            record: {
              source: "hubspot",
              recordId: "contact-1",
              lifecycleStage: "customer",
              profile: {
                email: "parent@example.com",
                support_note: "The reset link is in Settings.",
              },
            },
          };
    },
    searchCustomerKnowledge: async () => {
      searches += 1;
      return { snapshotId: "gbrain-snapshot-v1", results: [] };
    },
    recordCustomerIdentityBinding: async () => undefined,
  };
  const agent = new DestinationAgent(
    {
      guidelinesResourceId: guidelines.resourceId,
      limits: { guidelinesMaxAgeMs: 300_000 },
    },
    capabilities,
    {
      assessHandoff: async () => ({
        action: "continue",
        reason: null,
        summaryEnglish: null,
      }),
      respond: async input => {
        assert.equal(input.turn.text, emailTurn.text);
        return {
          action: "reply",
          reply: "The reset link is in Settings.",
          claims: [{
            text: "The reset link is in Settings.",
            sourceId: "customer-record:hubspot:contact-1:v2",
            quote: "The reset link is in Settings.",
          }],
          qualificationUpdates: {},
          qualificationQuestionField: null,
          conversionGoalId: null,
          handoffReason: null,
          sentiment: "neutral",
        };
      },
    },
  );
  const challenged = await agent.prepare({
    destination: "support",
    conversationGenerationId: "generation:support-mismatch",
    turn: emailTurn,
    history: [],
    state: initialDestinationConversationState,
    evaluatedAt: "2026-08-18T10:01:00.000Z",
  });
  assert.equal(challenged.plan.reason, "identity_confirmation");
  const result = await agent.prepare({
    destination: "support",
    conversationGenerationId: "generation:support-mismatch",
    turn: {
      ...emailTurn,
      eventId: "support-mismatch-2",
      turnId: "42:mismatch-2",
      sourceMessageId: "111",
      text: "parent@example.com",
    },
    history: [],
    state: challenged.state,
    evaluatedAt: "2026-08-18T10:02:00.000Z",
  });
  assert.equal(result.plan.status, "reply", JSON.stringify(result.plan));
  assert.equal(result.plan.reason, "grounded_answer");
  assert.equal(result.state.support.identityBinding.customerRecordId, "contact-1");
  assert.equal(searches, 1);
});

test("Sales qualification keeps source provenance and schedules only one grounded nudge", async () => {
  const salesContent = {
    schemaVersion: "1",
    namespace: "sales",
    snapshotId: "sales-snapshot-v1",
    resolvedAt: "2026-08-18T10:00:00.000Z",
    versions: [
      {
        slot: "approved_qa",
        versionId: "sales-qa-v1",
        versionNumber: 1,
        contentHash: "c".repeat(64),
        payload: { text: "Tuition is 100 USD." },
      },
      {
        slot: "sales_configuration",
        versionId: "sales-configuration-v1",
        versionNumber: 1,
        contentHash: "e".repeat(64),
        payload: {
          compiled: {
            conversionGoals: [{
              id: "book_call",
              name: "Book a call",
              enabled: true,
              eligibility: "The customer explicitly wants to speak with Sales.",
              requiredQualificationFields: ["start_month"],
            }],
          },
        },
      },
    ],
  };
  let salesCalls = 0;
  const agent = new DestinationAgent(
    {
      guidelinesResourceId: guidelines.resourceId,
      salesAutomation: {
        qualificationFields: ["start_month"],
        requiredQualificationFields: ["start_month"],
        conversionGoals: [
          {
            id: "legacy_goal",
            name: "Legacy goal",
            enabled: true,
            eligibility: "Deployment fallback only.",
            requiredQualificationFields: [],
          },
        ],
        recoveryPolicy: { chatDelayMinutes: 60, emailDelayMinutes: 1_440 },
      },
      limits: { guidelinesMaxAgeMs: 300_000 },
    },
    {
      getAgentContentSnapshot: async () => salesContent,
      getCommunicationGuidelines: async () => guidelines,
    },
    {
      assessHandoff: async () => ({
        action: "continue",
        reason: null,
        summaryEnglish: null,
      }),
      respond: async () => {
        salesCalls += 1;
        return salesCalls === 1
          ? proposal({
              reply: "Tuition is 100 USD. Would you like to book a call?",
              claims: [
                {
                  text: "Tuition is 100 USD.",
                  sourceId: "agent-content:approved_qa:sales-qa-v1",
                  quote: "Tuition is 100 USD.",
                },
              ],
              qualificationUpdates: {},
              qualificationQuestionField: "start_month",
              conversionGoalId: null,
            })
          : proposal({
              reply: "Tuition is 100 USD.",
              claims: [{
                text: "Tuition is 100 USD.",
                sourceId: "agent-content:approved_qa:sales-qa-v1",
                quote: "Tuition is 100 USD.",
              }],
              qualificationUpdates: { start_month: "October" },
              qualificationQuestionField: null,
              conversionGoalId: "book_call",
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
      text: "I would like to learn more.",
    },
    history: [],
    state: initialDestinationConversationState,
    evaluatedAt: "2026-08-18T10:01:00.000Z",
  });
  assert.equal(result.plan.status, "reply", JSON.stringify(result.plan));
  assert.equal(result.state.sales.selectedGoalId, null);
  assert.equal(result.state.sales.qualification.start_month, undefined);
  assert.equal(result.plan.recoveryNudge?.dueAt, "2026-08-18T11:01:00.000Z");

  const converted = await agent.prepare({
    destination: "sales",
    conversationGenerationId: "generation:sales-1",
    turn: {
      ...firstTurn,
      providerOwner: "sales",
      eventId: "sales-2",
      turnId: "42:sales-2",
      sourceMessageId: "121",
      text: "October, please book a call.",
    },
    history: [],
    state: result.state,
    evaluatedAt: "2026-08-18T10:02:00.000Z",
  });
  assert.equal(converted.plan.status, "handoff");
  assert.equal(converted.plan.reason, "policy_requires_human");
  assert.equal(converted.state.sales.selectedGoalId, "book_call");
  assert.deepEqual(converted.state.sales.qualification.start_month, {
    value: "October",
    sourceMessageId: "121",
    capturedAt: "2026-08-18T10:02:00.000Z",
  });
  assert.match(converted.plan.handoffContext, /Book a call/);
});

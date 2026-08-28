import assert from "node:assert/strict";
import test from "node:test";

import { initialDestinationConversationState } from "../dist/contracts.js";
import { CustomerConversation } from "../dist/temporal/conversation.js";

const NOW = "2026-08-19T10:00:00.000Z";

const turn = {
  kind: "customer_message",
  eventId: "event-1",
  contactId: 42,
  occurredAt: "2026-08-19T09:59:00.000Z",
  providerOwner: "sales",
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
  channel: "whatsapp",
  threadKey: "whatsapp:9:42",
  contentType: "text",
  text: "When does the next course start?",
  customerUsedEmoji: false,
  emailReplyToMessageId: null,
  identifiers: { email: null, phone: null, crmIdentity: null },
};

const operatorMessage = {
  kind: "operator_message",
  eventId: "event-operator",
  contactId: 42,
  occurredAt: "2026-08-19T09:59:30.000Z",
  providerOwner: "sales",
  policy: turn.policy,
  sourceMessageId: "101",
  operatorId: 7,
};

const replyPlan = {
  decisionId: "agent:sales:event-1",
  destination: "sales",
  status: "reply",
  reason: "grounded_answer",
  text: "The next course starts in May.",
  contentSnapshotId: "snapshot-1",
  guidelinesResourceVersion: "guidelines-v1",
  crmOutcome: null,
  recoveryNudge: null,
};

function receipt(kind, status, decisionId = replyPlan.decisionId) {
  return {
    receiptId: `receipt:${decisionId}:${kind}`,
    decisionId,
    kind,
    status,
    providerReference: status === "confirmed" ? "555" : null,
    guidelinesResourceVersion: replyPlan.guidelinesResourceVersion,
    recordedAt: NOW,
  };
}

/** Records every provider effect so a test can assert what the customer saw. */
function createActivities(overrides = {}) {
  const calls = {
    sends: 0,
    acknowledgements: 0,
    reconciles: 0,
    intents: [],
    receipts: [],
    assignments: [],
    comments: [],
    outcomes: [],
    preparedDestinations: [],
    order: [],
  };
  const activities = {
    getRespondRoutingHistory: async () => [],
    assessReceptionPurpose: async () => {
      throw new Error("reception is not exercised here");
    },
    getCustomerRoutingStatus: async () => ({
      status: "prospective",
      sourceVersion: "v1",
    }),
    getCurrentProviderOwner: async () => "support",
    recordAutomationPermission: async () => undefined,
    recordRoutingDecision: async () => undefined,
    recordEffectIntent: async intent => {
      calls.intents.push(intent);
    },
    ensureRespondAssignment: async input => {
      calls.assignments.push(input.decision.destination);
      calls.order.push("assignment");
      return receipt("assignment", "confirmed", input.decision.decisionId);
    },
    prepareReceptionAcknowledgement: async () => ({
      status: "suppressed",
      guidelinesResourceVersion: replyPlan.guidelinesResourceVersion,
      violatedRuleIds: [],
    }),
    sendRespondAcknowledgement: async input => {
      calls.acknowledgements += 1;
      calls.order.push("acknowledgement");
      return receipt("acknowledgement", "confirmed", input.decisionId);
    },
    reconcileRespondAcknowledgement: async () =>
      receipt("acknowledgement", "confirmed"),
    recordEffectReceipt: async value => {
      calls.receipts.push(value);
    },
    recordDestinationActivation: async () => undefined,
    prepareDestinationTurn: async input => {
      calls.preparedDestinations.push(input.destination);
      return {
        state: initialDestinationConversationState,
        plan: { ...replyPlan, destination: input.destination },
      };
    },
    revalidateDestinationReply: async () => true,
    sendAgentReply: async () => {
      calls.sends += 1;
      return receipt("agent_reply", "confirmed");
    },
    reconcileAgentReply: async () => {
      calls.reconciles += 1;
      return receipt("agent_reply", "confirmed");
    },
    ensureDestinationHandoff: async () => receipt("assignment", "confirmed"),
    addInternalHandoffComment: async input => {
      calls.comments.push(input.text);
    },
    recordConversationOutcome: async outcome => {
      calls.outcomes.push(outcome);
      return "recorded";
    },
    prepareRecoveryNudge: async () => null,
    ...overrides,
  };
  return { activities, calls };
}

function conversationWith(overrides) {
  const { activities, calls } = createActivities(overrides);
  return {
    conversation: new CustomerConversation(activities, () => NOW, 42),
    calls,
  };
}

test("a confirmed reply records intent and receipt under one shared identity", async () => {
  const { conversation, calls } = conversationWith();
  conversation.admit(turn);
  await conversation.drainQueue();

  assert.equal(calls.sends, 1);
  assert.equal(calls.reconciles, 0);
  const reply = calls.receipts.find(entry => entry.kind === "agent_reply");
  assert.ok(reply);
  assert.equal(reply.status, "confirmed");
  assert.equal(reply.receiptId, `receipt:${replyPlan.decisionId}:agent_reply`);
  assert.ok(
    calls.intents.some(
      intent => intent.intentId === `intent:${replyPlan.decisionId}:agent_reply`,
    ),
    "the reply intent must be recorded before the reply is sent",
  );
  assert.equal(conversation.state().lastFailure, null);
});

test("a send that throws is reconciled instead of sent twice", async () => {
  const { conversation, calls } = conversationWith({
    sendAgentReply: async () => {
      throw new Error("provider timed out");
    },
  });
  conversation.admit(turn);
  await conversation.drainQueue();

  assert.equal(calls.reconciles, 1);
  const reply = calls.receipts.find(entry => entry.kind === "agent_reply");
  assert.equal(reply.status, "confirmed");
  assert.equal(conversation.state().lastFailure, null);
});

test("an unrecorded intent stops the effect before the customer is contacted", async () => {
  const { conversation, calls } = conversationWith({
    recordEffectIntent: async intent => {
      if (intent.kind === "agent_reply") throw new Error("state unavailable");
      calls.intents.push(intent);
    },
  });
  conversation.admit(turn);
  await conversation.drainQueue();

  assert.equal(calls.sends, 0, "no reply may be sent without a durable intent");
  assert.equal(
    conversation.state().lastFailure,
    "agent_reply_intent_persistence",
  );
});

test("an operator taking over blocks the automated reply to a queued turn", async () => {
  const { conversation, calls } = conversationWith();
  conversation.admit(operatorMessage);
  conversation.admit(turn);
  await conversation.drainQueue();

  assert.equal(calls.sends, 0);
  const state = conversation.state();
  assert.equal(state.humanControlled, true);
  assert.equal(state.automatedOwner, null);
});

test("a replayed provider event is admitted once", () => {
  const { conversation } = conversationWith();
  conversation.admit(turn);
  conversation.admit({ ...turn });

  assert.equal(conversation.state().pendingEventCount, 1);
});

test("carried state resumes a conversation without replaying its turns", async () => {
  const { conversation, calls } = conversationWith();
  conversation.admit(turn);
  await conversation.drainQueue();

  const { activities } = createActivities();
  const resumed = new CustomerConversation(
    activities,
    () => NOW,
    42,
    conversation.carry(),
  );
  resumed.admit(turn);
  await resumed.drainQueue();

  assert.equal(calls.sends, 1, "the same turn must not be answered twice");
  assert.equal(resumed.state().processedTurnCount, 1);
});

test("Reception does not add an acknowledgement when Sales answers immediately", async () => {
  const { conversation, calls } = conversationWith({
    assessReceptionPurpose: async input => ({
      explicitHumanRequest: false,
      explicitHumanEvidence: null,
      purposes: [{
        kind: "commercial",
        evidence: {
          messageId: input.turn.sourceMessageId,
          excerpt: input.turn.text,
        },
      }],
      confidence: "high",
    }),
    prepareReceptionAcknowledgement: async () => ({
      status: "approved",
      text: "Happy to help. I'm checking this for you.",
      guidelinesResourceVersion: "guidelines-v1",
    }),
  });
  conversation.admit({ ...turn, providerOwner: "reception" });
  await conversation.drainQueue();

  assert.equal(calls.sends, 1);
  assert.equal(calls.acknowledgements, 0);
  assert.deepEqual(calls.assignments, ["sales"]);
});

test("Reception sends a neutral acknowledgement before assigning a person", async () => {
  const { conversation, calls } = conversationWith({
    assessReceptionPurpose: async input => ({
      explicitHumanRequest: true,
      explicitHumanEvidence: {
        messageId: input.turn.sourceMessageId,
        excerpt: input.turn.text,
      },
      purposes: [{
        kind: "general",
        evidence: {
          messageId: input.turn.sourceMessageId,
          excerpt: input.turn.text,
        },
      }],
      confidence: "high",
    }),
    prepareReceptionAcknowledgement: async () => ({
      status: "approved",
      text: "Happy to help. I'm checking this for you.",
      guidelinesResourceVersion: "guidelines-v1",
    }),
  });
  conversation.admit({
    ...turn,
    providerOwner: "reception",
    text: "Could I speak with a person?",
  });
  await conversation.drainQueue();

  assert.equal(calls.acknowledgements, 1);
  assert.deepEqual(calls.assignments, ["human"]);
  assert.deepEqual(calls.order, ["acknowledgement", "assignment"]);
  assert.equal(calls.sends, 0);
});

test("a destination handoff writes one English note and hard-stops replies", async () => {
  const handoffContext = [
    "Customer handoff",
    "Agent: Sales",
    "Reason: The customer requested a callback.",
    "Original customer message (verbatim):",
    turn.text,
  ].join("\n");
  const outcome = {
    schemaVersion: "1",
    outcomeId: "agent:sales:event-1",
    producer: "sales_agent",
    customer: { hubspotRecordId: null, email: null, phone: null },
    properties: { customer_agent_handoff_note: handoffContext },
    followUp: null,
  };
  const { conversation, calls } = conversationWith({
    prepareReceptionAcknowledgement: async () => ({
      status: "approved",
      text: "Happy to help. I'm checking this for you.",
      guidelinesResourceVersion: "guidelines-v1",
    }),
    prepareDestinationTurn: async input => {
      calls.preparedDestinations.push(input.destination);
      return {
        state: initialDestinationConversationState,
        plan: {
          decisionId: "agent:sales:event-1",
          destination: "sales",
          status: "handoff",
          handoffContext,
          reason: "callback_requested",
          contentSnapshotId: "snapshot-1",
          guidelinesResourceVersion: null,
          crmOutcome: outcome,
          recoveryNudge: null,
        },
      };
    },
  });
  conversation.admit(turn);
  await conversation.drainQueue();

  assert.equal(calls.sends, 0);
  assert.equal(calls.acknowledgements, 1);
  assert.deepEqual(calls.comments, [handoffContext]);
  assert.equal(
    calls.outcomes[0].properties.customer_agent_handoff_note,
    handoffContext,
  );
  assert.equal(conversation.state().humanControlled, true);
  assert.equal(conversation.state().automatedOwner, null);
});

test("assigning an automated owner reprocesses the latest turn without a new message", async () => {
  const { conversation, calls } = conversationWith({
    prepareReceptionAcknowledgement: async () => ({
      status: "suppressed",
      guidelinesResourceVersion: "guidelines-v1",
      violatedRuleIds: [],
    }),
    prepareDestinationTurn: async input => {
      calls.preparedDestinations.push(input.destination);
      if (input.destination === "sales") {
        return {
          state: initialDestinationConversationState,
          plan: {
            decisionId: "agent:sales:event-1",
            destination: "sales",
            status: "handoff",
            handoffContext: "Customer handoff\nAgent: Sales",
            reason: "policy_requires_human",
            contentSnapshotId: "snapshot-1",
            guidelinesResourceVersion: null,
            crmOutcome: null,
            recoveryNudge: null,
          },
        };
      }
      return {
        state: initialDestinationConversationState,
        plan: { ...replyPlan, destination: "support" },
      };
    },
  });
  conversation.admit(turn);
  await conversation.drainQueue();
  conversation.admit({
    kind: "assignment_changed",
    eventId: "assignment-support-1",
    contactId: 42,
    occurredAt: "2026-08-19T10:01:00.000Z",
    providerOwner: "support",
    policy: turn.policy,
  });
  await conversation.drainQueue();

  assert.deepEqual(calls.preparedDestinations, ["sales", "support"]);
  assert.equal(calls.sends, 1);
  assert.equal(conversation.state().automatedOwner, "support");
  assert.equal(conversation.state().humanControlled, false);
});

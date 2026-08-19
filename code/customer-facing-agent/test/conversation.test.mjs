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
  const calls = { sends: 0, reconciles: 0, intents: [], receipts: [] };
  const activities = {
    getRespondRoutingHistory: async () => [],
    assessReceptionPurpose: async () => {
      throw new Error("reception is not exercised here");
    },
    getCustomerRoutingStatus: async () => ({
      status: "prospective",
      sourceVersion: "v1",
    }),
    recordAutomationPermission: async () => undefined,
    recordRoutingDecision: async () => undefined,
    recordEffectIntent: async intent => {
      calls.intents.push(intent);
    },
    ensureRespondAssignment: async () => receipt("assignment", "confirmed"),
    prepareReceptionAcknowledgement: async () => ({
      status: "suppressed",
      guidelinesResourceVersion: replyPlan.guidelinesResourceVersion,
      violatedRuleIds: [],
    }),
    sendRespondAcknowledgement: async () =>
      receipt("acknowledgement", "confirmed"),
    reconcileRespondAcknowledgement: async () =>
      receipt("acknowledgement", "confirmed"),
    recordEffectReceipt: async value => {
      calls.receipts.push(value);
    },
    recordDestinationActivation: async () => undefined,
    prepareDestinationTurn: async () => ({
      state: initialDestinationConversationState,
      plan: replyPlan,
    }),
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
    recordConversationOutcome: async () => "recorded",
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

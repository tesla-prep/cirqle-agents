import assert from "node:assert/strict";
import test from "node:test";

import {
  advanceConversationGeneration,
  applyOperatorTakeover,
  applyProviderAssignment,
  evaluateAutomationPermission,
  eventRequiresImmediateTakeover,
  initialHumanControlState,
} from "../dist/human-control.js";

const turn = {
  kind: "customer_message",
  eventId: "event-1",
  contactId: 42,
  occurredAt: "2026-08-18T10:00:00.000Z",
  providerOwner: "unassigned",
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
  text: "Hello",
  customerUsedEmoji: false,
  emailReplyToMessageId: null,
  identifiers: { email: null, phone: null, crmIdentity: null },
};

test("customer messages neither release nor restart a human takeover window", () => {
  const takeover = applyOperatorTakeover(
    initialHumanControlState,
    "2026-08-18T10:00:00.000Z",
  );
  const during = evaluateAutomationPermission(
    takeover,
    "2026-08-18T10:20:00.000Z",
    1_800_000,
  );
  assert.equal(during.allowed, false);
  assert.equal(during.state.lastOperatorActivityAt, "2026-08-18T10:00:00.000Z");
  const expired = evaluateAutomationPermission(
    during.state,
    "2026-08-18T10:31:00.000Z",
    1_800_000,
  );
  assert.equal(expired.allowed, true);
  assert.equal(expired.reason, "human_takeover_expired");
  assert.deepEqual(expired.state, initialHumanControlState);
});

test("an explicit human assignment blocks automatic resume", () => {
  const assigned = applyProviderAssignment(
    initialHumanControlState,
    "human",
    "2026-08-18T10:00:00.000Z",
  );
  const result = evaluateAutomationPermission(
    assigned,
    "2026-08-19T10:00:00.000Z",
    1_800_000,
  );
  assert.equal(result.allowed, false);
  assert.equal(result.reason, "human_assigned");
});

test("verified operator activity raises an immediate side-effect barrier", () => {
  assert.equal(
    eventRequiresImmediateTakeover({
      kind: "operator_message",
      eventId: "operator-event",
      contactId: 42,
      occurredAt: "2026-08-18T10:01:00.000Z",
      providerOwner: "sales",
      policy: turn.policy,
      sourceMessageId: "101",
      operatorId: 99,
    }),
    true,
  );
  assert.equal(eventRequiresImmediateTakeover(turn), false);
  assert.equal(
    eventRequiresImmediateTakeover({ ...turn, providerOwner: "unrecognized" }),
    true,
  );
});

test("chat generations use inactivity while one email thread keeps its generation", () => {
  const first = advanceConversationGeneration(null, turn, 1_800_000);
  const withinWindow = advanceConversationGeneration(
    first,
    {
      ...turn,
      eventId: "event-2",
      turnId: "42:101",
      occurredAt: "2026-08-18T10:29:00.000Z",
    },
    1_800_000,
  );
  assert.equal(withinWindow.id, first.id);
  const afterWindow = advanceConversationGeneration(
    withinWindow,
    {
      ...turn,
      eventId: "event-3",
      turnId: "42:102",
      occurredAt: "2026-08-18T10:59:00.000Z",
    },
    1_800_000,
  );
  assert.notEqual(afterWindow.id, first.id);

  const email = { ...turn, channel: "email", threadKey: "email:9:42:thread" };
  const firstEmail = advanceConversationGeneration(null, email, 1_800_000);
  const replyEmail = advanceConversationGeneration(
    firstEmail,
    { ...email, eventId: "event-email-2", turnId: "42:103" },
    1_800_000,
  );
  assert.equal(replyEmail.id, firstEmail.id);
  assert.equal(replyEmail.threadKey, firstEmail.threadKey);
  const otherThread = advanceConversationGeneration(
    replyEmail,
    {
      ...email,
      eventId: "event-email-3",
      turnId: "42:104",
      threadKey: "email:9:42:other-thread",
    },
    1_800_000,
  );
  assert.notEqual(otherThread.id, firstEmail.id);
});

import assert from "node:assert/strict";
import test from "node:test";

import {
  createReceptionRoutingTransition,
  decideReceptionRoute,
  resolveAutomatedOwner,
} from "../dist/reception-routing.js";

const baseTurn = {
  kind: "customer_message",
  eventId: "event-1",
  contactId: 42,
  occurredAt: "2026-08-18T10:00:00.000Z",
  providerOwner: "unassigned",
  policy: {
    chatGenerationIdleMs: 1_800_000,
    humanTakeoverIdleMs: 1_800_000,
    receptionEnabled: true,
  },
  turnId: "42:100",
  sourceMessageId: "100",
  providerChannelId: 9,
  channel: "messenger",
  threadKey: "messenger:9:42",
  contentType: "text",
  text: "How much is the next course?",
  customerUsedEmoji: false,
  emailReplyToMessageId: null,
  identifiers: { email: null, phone: null, crmIdentity: null },
};

function route({
  turn = baseTurn,
  status = "prospective",
  purposes = [{ kind: "commercial", evidence: "How much" }],
  confidence = "high",
  explicitHumanRequest = false,
  explicitHumanEvidence = null,
  history = [],
} = {}) {
  return decideReceptionRoute({
    turn,
    conversationGenerationId: "generation:event-1",
    assessment: {
      explicitHumanRequest,
      explicitHumanEvidence:
        typeof explicitHumanEvidence === "string"
          ? { messageId: turn.sourceMessageId, excerpt: explicitHumanEvidence }
          : explicitHumanEvidence,
      purposes: purposes.map(purpose => ({
        ...purpose,
        evidence:
          typeof purpose.evidence === "string"
            ? { messageId: turn.sourceMessageId, excerpt: purpose.evidence }
            : purpose.evidence,
      })),
      confidence,
    },
    history,
    customerStatus: { status, sourceVersion: "v1" },
    decidedAt: "2026-08-18T10:00:01.000Z",
  });
}

test("Reception routing applies the deterministic precedence table", () => {
  const humanTurn = {
    ...baseTurn,
    text: "Please let me speak to a person about the price",
  };
  assert.equal(
    route({
      turn: humanTurn,
      explicitHumanRequest: true,
      explicitHumanEvidence: "speak to a person",
      purposes: [{ kind: "commercial", evidence: "price" }],
    }).reason,
    "explicit_human_request",
  );
  assert.equal(
    route({
      turn: { ...baseTurn, text: "The app is broken. What is the price?" },
      purposes: [
        { kind: "current_service_support", evidence: "app is broken" },
        { kind: "commercial", evidence: "price" },
      ],
    }).reason,
    "multiple_destinations",
  );
  assert.equal(route({ confidence: "medium" }).reason, "uncertain_assessment");
  assert.equal(
    route({
      turn: { ...baseTurn, text: "Hello there" },
      purposes: [{ kind: "general", evidence: "Hello" }],
    }).reason,
    "uncovered_purpose",
  );
  assert.equal(route({ status: "unavailable" }).destination, "sales");
  assert.equal(
    route({ status: "enrolled" }).reason,
    "enrolled_commercial_request",
  );
  assert.equal(
    route({
      turn: { ...baseTurn, text: "I cannot open my current class" },
      status: "enrolled",
      purposes: [
        {
          kind: "current_service_support",
          evidence: "cannot open my current class",
        },
      ],
    }).destination,
    "support",
  );
  assert.equal(route().destination, "sales");
});

test("Reception rejects model evidence that is not present in the source turn", () => {
  const decision = route({
    purposes: [{ kind: "commercial", evidence: "invented price request" }],
  });
  assert.equal(decision.destination, "human");
  assert.equal(decision.reason, "invalid_model_evidence");
});

test("routing evidence is bound to a referenced customer history message", () => {
  const history = [
    { messageId: "90", actor: "customer", text: "I need help with my class" },
    { messageId: "91", actor: "operator", text: "The price is 100" },
  ];
  const support = route({
    turn: { ...baseTurn, text: "It still fails" },
    status: "enrolled",
    history,
    purposes: [
      {
        kind: "current_service_support",
        evidence: { messageId: "90", excerpt: "help with my class" },
      },
    ],
  });
  assert.equal(support.destination, "support");

  const untrustedOperatorEvidence = route({
    history,
    purposes: [
      {
        kind: "commercial",
        evidence: { messageId: "91", excerpt: "price is 100" },
      },
    ],
  });
  assert.equal(untrustedOperatorEvidence.reason, "invalid_model_evidence");
});

test("exclusive dispatch resolves zero or one automated owner", () => {
  assert.equal(resolveAutomatedOwner("unassigned", true), "reception");
  assert.equal(resolveAutomatedOwner("reception", true), "reception");
  assert.equal(resolveAutomatedOwner("sales", true), "sales");
  assert.equal(resolveAutomatedOwner("support", true), "support");
  assert.equal(resolveAutomatedOwner("human", true), null);
  assert.equal(resolveAutomatedOwner("unrecognized", true), null);
  assert.equal(resolveAutomatedOwner("sales", false), null);
});

test("durable transition carries the original turn exactly once", () => {
  const decision = route();
  const receipt = {
    receiptId: `receipt:${decision.decisionId}:assignment`,
    decisionId: decision.decisionId,
    kind: "assignment",
    status: "confirmed",
    providerReference: "12",
    recordedAt: decision.createdAt,
  };
  const activation = createReceptionRoutingTransition({
    decision,
    assignmentReceipt: receipt,
    originalTurn: baseTurn,
    activatedAt: "2026-08-18T10:00:02.000Z",
    existingActivationIds: new Set(),
  });
  assert.ok(activation);
  assert.deepEqual(activation.originalTurn, baseTurn);
  assert.equal(activation.destination, "sales");
  assert.equal(
    createReceptionRoutingTransition({
      decision,
      assignmentReceipt: receipt,
      originalTurn: baseTurn,
      activatedAt: "2026-08-18T10:00:03.000Z",
      existingActivationIds: new Set([activation.activationId]),
    }),
    null,
  );
  assert.equal(
    createReceptionRoutingTransition({
      decision,
      assignmentReceipt: { ...receipt, status: "unknown" },
      originalTurn: baseTurn,
      activatedAt: "2026-08-18T10:00:03.000Z",
      existingActivationIds: new Set(),
    }),
    null,
  );
});

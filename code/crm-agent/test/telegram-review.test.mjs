import assert from "node:assert/strict";
import test from "node:test";

import {
  createCorrectedProposal,
  referencedProposalIds,
} from "../dist/review.js";
import {
  renderProposalBatchSummary,
  renderProposalReview,
} from "../dist/telegram-review-renderer.js";
import { CrmApplication } from "../dist/application.js";

const proposal = {
  proposalId: `crm_proposal_${"a".repeat(64)}`,
  lineageId: `crm_lineage_${"b".repeat(64)}`,
  version: 1,
  scheduled: true,
  createdAt: "2026-08-17T10:05:00.000Z",
  match: {
    status: "matched",
    objectType: "contact",
    candidates: [
      {
        recordId: "contact-1",
        matchedBy: "email",
        matchedValue: "alice@example.com",
      },
    ],
    missingInformation: [],
  },
  operation: {
    kind: "set_property",
    propertyName: "preferred_callback_time",
    currentValue: "Friday",
    proposedValue: "Monday",
  },
  reason: "The student explicitly changed the callback day.",
  sourceType: "student_update",
  matchingPattern: "contact_by_email",
  sourceEvidence: {
    sourceId: "operations",
    slug: "students/alice",
    versionId: "revision-2",
    revisedAt: "2026-08-17T10:04:00.000Z",
    deltaId: "delta-1",
    contentFingerprint: "fingerprint-1",
    excerpt: "Alice asked to be called Monday.",
  },
  reviewStatus: "pending",
  appliedReviewDecisionIds: [],
  reviewConflicts: [],
};

test("review association uses an explicit proposal ID or Telegram reply mapping", () => {
  const mappings = [{ telegramMessageId: 700, proposalIds: [proposal.proposalId] }];
  assert.deepEqual(
    referencedProposalIds({
      text: `approve ${proposal.proposalId}`,
      mappings,
      proposals: [proposal],
    }),
    [proposal.proposalId],
  );
  assert.deepEqual(
    referencedProposalIds({
      text: "одобряю",
      replyToMessageId: 700,
      mappings,
      proposals: [proposal],
    }),
    [proposal.proposalId],
  );
  assert.deepEqual(
    referencedProposalIds({
      text: `approve crm_proposal_${"c".repeat(64)}`,
      mappings,
      proposals: [proposal],
    }),
    [],
  );
});

test("a correction creates a new immutable proposal version", () => {
  const corrected = createCorrectedProposal(
    proposal,
    {
      proposalId: proposal.proposalId,
      proposedValue: "Tuesday",
      targetRecordId: null,
    },
    "2026-08-17T10:07:00.000Z",
  );

  assert.equal(corrected.version, 2);
  assert.equal(corrected.proposalId, `${proposal.lineageId}_v2`);
  assert.equal(corrected.operation.proposedValue, "Tuesday");
  assert.equal(proposal.operation.proposedValue, "Monday");
});

test("plain-text review messages keep identifiers and required proposal context", () => {
  const rendered = renderProposalReview(proposal);
  assert.ok(rendered.length <= 4_096);
  assert.match(rendered, new RegExp(proposal.proposalId));
  assert.match(rendered, /Target: contact contact-1/);
  assert.match(rendered, /Current: Friday/);
  assert.match(rendered, /Proposed: Monday/);
  assert.match(rendered, /Source: operations\/students\/alice revision revision-2/);
  assert.doesNotMatch(rendered, /<[^>]+>/);
});

test("batch summary includes window, outcome, and proposal count", () => {
  const summary = renderProposalBatchSummary({
    proposalBatchId: "proposal-batch-1",
    reconciliationBatchId: "scan-1",
    checkpoint: "2026-08-17T10:00:00.000Z",
    cutoff: "2026-08-17T10:05:00.000Z",
    outcome: "proposals",
    proposals: [proposal],
  });
  assert.match(summary, /2026-08-17T10:00:00.000Z/);
  assert.match(summary, /Outcome: proposals/);
  assert.match(summary, /Proposals: 1/);
});

test("Telegram review ingress rejects every chat except the configured CRM chat", async () => {
  let reviewCalls = 0;
  const temporal = {
    async executeTelegramReviewMessage() {
      reviewCalls += 1;
      return { handled: true, message: "Recorded." };
    },
  };
  const application = new CrmApplication(
    {
      telegramChatId: -10042,
      allowedTelegramUserIds: new Set([7]),
      limits: {
        maxConcurrentRuns: 2,
        maxTextCharacters: 20_000,
        clarificationTtlMs: 60_000,
      },
    },
    temporal,
  );

  assert.deepEqual(
    await application.handleTelegramText({
      chatId: -10099,
      messageId: 1,
      senderUserId: 7,
      text: "approve",
    }),
    { kind: "unauthorized" },
  );
  assert.equal(reviewCalls, 0);
  assert.deepEqual(
    await application.handleTelegramText({
      chatId: -10042,
      messageId: 2,
      senderUserId: 7,
      text: "approve",
    }),
    { kind: "review", message: "Recorded." },
  );
  assert.equal(reviewCalls, 1);
});

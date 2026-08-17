import assert from "node:assert/strict";
import test from "node:test";

import {
  materializeProposalBatch,
} from "../dist/proposals.js";
import { calculateApprovalReadiness } from "../dist/readiness.js";
import { isReadOnlyOfficialHubSpotTool } from "../dist/official-hubspot-mcp.js";

const reconciliation = {
  batchId: "scan-1",
  checkpoint: "2026-08-17T10:00:00.000Z",
  cutoff: "2026-08-17T10:05:00.000Z",
  outcome: "changes",
  deferredCandidates: [],
  sourceFingerprints: { "operations:students/alice": "fingerprint-1" },
  deltas: [
    {
      sourceId: "operations",
      slug: "students/alice",
      versionId: "revision-2",
      revisedAt: "2026-08-17T10:04:00.000Z",
      compiledTruth: "Alice asked to be called tomorrow.",
      frontmatter: { type: "student" },
      deltaId: "delta-1",
      contentFingerprint: "fingerprint-1",
    },
  ],
};

const matchedDraft = {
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
  reason: "The student explicitly changed the requested callback day.",
  evidenceExcerpt: "asked to be called tomorrow",
  sourceType: "student_update",
  matchingPattern: "contact_by_email",
};

test("proposal builder excludes unrelated revisions and records no-change", () => {
  const batch = materializeProposalBatch({
    reconciliation,
    draftsByDeltaId: { "delta-1": { proposals: [] } },
    reviewHistory: [],
  });

  assert.equal(batch.outcome, "no_change");
  assert.deepEqual(batch.proposals, []);
  assert.equal(batch.reconciliationBatchId, "scan-1");
});

test("proposal-builder HubSpot tool filter is positive and fail-closed", () => {
  assert.equal(isReadOnlyOfficialHubSpotTool("search_crm_objects"), true);
  assert.equal(isReadOnlyOfficialHubSpotTool("get_user_details"), true);
  assert.equal(isReadOnlyOfficialHubSpotTool("create_crm_object"), false);
  assert.equal(isReadOnlyOfficialHubSpotTool("update-crm-object"), false);
  assert.equal(isReadOnlyOfficialHubSpotTool("custom_action"), false);
});

test("proposal builder binds source evidence, current value, and a stable unique match", () => {
  const input = {
    reconciliation,
    draftsByDeltaId: { "delta-1": { proposals: [matchedDraft] } },
    reviewHistory: [],
  };
  const first = materializeProposalBatch(input);
  const retry = materializeProposalBatch(input);

  assert.equal(first.proposals.length, 1);
  assert.equal(first.proposals[0].proposalId, retry.proposals[0].proposalId);
  assert.equal(first.proposals[0].reviewStatus, "pending");
  assert.equal(first.proposals[0].operation.currentValue, "Friday");
  assert.deepEqual(first.proposals[0].sourceEvidence, {
    sourceId: "operations",
    slug: "students/alice",
    versionId: "revision-2",
    revisedAt: "2026-08-17T10:04:00.000Z",
    deltaId: "delta-1",
    contentFingerprint: "fingerprint-1",
    excerpt: "asked to be called tomorrow",
  });
});

test("ambiguous and incomplete proposals remain blocked", () => {
  const ambiguous = {
    ...matchedDraft,
    match: {
      ...matchedDraft.match,
      status: "ambiguous",
      candidates: [
        ...matchedDraft.match.candidates,
        {
          recordId: "contact-2",
          matchedBy: "email",
          matchedValue: "alice@example.com",
        },
      ],
    },
  };
  const batch = materializeProposalBatch({
    reconciliation,
    draftsByDeltaId: { "delta-1": { proposals: [ambiguous] } },
    reviewHistory: [],
  });

  assert.equal(batch.proposals[0].reviewStatus, "blocked");
  assert.equal(batch.proposals[0].match.candidates.length, 2);
  assert.throws(
    () =>
      materializeProposalBatch({
        reconciliation,
        draftsByDeltaId: {
          "delta-1": {
            proposals: [
              {
                ...matchedDraft,
                match: {
                  ...matchedDraft.match,
                  status: "incomplete",
                  candidates: [],
                  missingInformation: [],
                },
              },
            ],
          },
        },
        reviewHistory: [],
      }),
    /missing information/,
  );
});

test("conflicting review history is retained instead of silently applied", () => {
  const batch = materializeProposalBatch({
    reconciliation,
    draftsByDeltaId: { "delta-1": { proposals: [matchedDraft] } },
    reviewHistory: [
      {
        decisionId: "decision-1",
        proposalKind: "set_property",
        crmField: "preferred_callback_time",
        instruction: "Use the weekday name.",
      },
      {
        decisionId: "decision-2",
        proposalKind: "set_property",
        crmField: "preferred_callback_time",
        instruction: "Use an ISO timestamp.",
      },
    ],
  });

  assert.deepEqual(batch.proposals[0].appliedReviewDecisionIds, []);
  assert.deepEqual(batch.proposals[0].reviewConflicts, [
    {
      decisionIds: ["decision-1", "decision-2"],
      instructions: ["Use an ISO timestamp.", "Use the weekday name."],
    },
  ]);
});

test("readiness counts latest corrected versions once and ignores direct requests", () => {
  const decisions = Array.from({ length: 100 }, (_, index) => ({
    decisionId: `decision-${index}`,
    proposalId: `proposal-${index}`,
    lineageId: `lineage-${index}`,
    proposalVersion: 1,
    scheduled: true,
    decision: "approved",
    decidedAt: new Date(Date.UTC(2026, 7, 17, 12, index)).toISOString(),
  }));
  decisions.push({
    decisionId: "old-rejection",
    proposalId: "proposal-0-v0",
    lineageId: "lineage-0",
    proposalVersion: 0,
    scheduled: true,
    decision: "rejected",
    decidedAt: "2026-08-17T11:00:00.000Z",
  });
  decisions.push({
    decisionId: "direct-request",
    proposalId: "direct-1",
    lineageId: "direct-1",
    proposalVersion: 1,
    scheduled: false,
    decision: "rejected",
    decidedAt: "2026-08-17T14:00:00.000Z",
  });

  assert.deepEqual(calculateApprovalReadiness(decisions), {
    reviewedCount: 100,
    sampleComplete: true,
    approvalRate: 1,
    targetReached: true,
  });
  assert.deepEqual(calculateApprovalReadiness(decisions.slice(0, 99)), {
    reviewedCount: 99,
    sampleComplete: false,
    approvalRate: 1,
    targetReached: false,
  });
});

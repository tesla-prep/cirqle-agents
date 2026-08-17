import assert from "node:assert/strict";
import test from "node:test";

import { reconcileGBrain } from "../dist/reconciliation.js";

const checkpoint = "2026-08-17T10:00:00.000Z";
const cutoff = "2026-08-17T10:05:00.000Z";

function reader(candidates, revisionsBySlug) {
  return {
    async listPagesUpdatedAfter(actualCheckpoint) {
      assert.equal(actualCheckpoint, checkpoint);
      return candidates;
    },
    async listRevisionSnapshots(candidate) {
      return revisionsBySlug[candidate.slug] ?? [];
    },
  };
}

test("reconciliation selects the latest immutable revision inside the scan window", async () => {
  const source = reader(
    [
      {
        sourceId: "operations",
        slug: "students/alice-example",
        updatedAt: "2026-08-17T10:06:00.000Z",
      },
    ],
    {
      "students/alice-example": [
        {
          sourceId: "operations",
          slug: "students/alice-example",
          versionId: "version-3",
          revisedAt: "2026-08-17T10:06:00.000Z",
          compiledTruth: "after cutoff",
          frontmatter: {},
        },
        {
          sourceId: "operations",
          slug: "students/alice-example",
          versionId: "version-2",
          revisedAt: "2026-08-17T10:04:00.000Z",
          compiledTruth: "eligible",
          frontmatter: { type: "student" },
        },
        {
          sourceId: "operations",
          slug: "students/alice-example",
          versionId: "version-1",
          revisedAt: checkpoint,
          compiledTruth: "already processed",
          frontmatter: {},
        },
      ],
    },
  );

  const batch = await reconcileGBrain(
    { checkpoint, cutoff, sourceFingerprints: {} },
    source,
  );

  assert.equal(batch.outcome, "changes");
  assert.equal(batch.deltas.length, 1);
  assert.equal(batch.deltas[0].versionId, "version-2");
  assert.equal(batch.deltas[0].compiledTruth, "eligible");
  assert.deepEqual(batch.deferredCandidates, []);
});

test("reconciliation is stable across retries and overlapping candidate rows", async () => {
  const candidate = {
    sourceId: "operations",
    slug: "parents/bob-example",
    updatedAt: "2026-08-17T10:03:00.000Z",
  };
  const source = reader([candidate, candidate], {
    "parents/bob-example": [
      {
        sourceId: "operations",
        slug: "parents/bob-example",
        versionId: "version-7",
        revisedAt: "2026-08-17T10:03:00.000Z",
        compiledTruth: "Call requested tomorrow",
        frontmatter: { owner: "owner-1" },
      },
    ],
  });

  const first = await reconcileGBrain(
    { checkpoint, cutoff, sourceFingerprints: {} },
    source,
  );
  const retry = await reconcileGBrain(
    { checkpoint, cutoff, sourceFingerprints: {} },
    source,
  );
  const overlap = await reconcileGBrain(
    {
      checkpoint,
      cutoff,
      sourceFingerprints: first.sourceFingerprints,
    },
    source,
  );

  assert.equal(first.batchId, retry.batchId);
  assert.equal(first.deltas[0].deltaId, retry.deltas[0].deltaId);
  assert.equal(overlap.outcome, "no_change");
  assert.deepEqual(overlap.deltas, []);
});

test("reconciliation defers a candidate without an eligible snapshot", async () => {
  const source = reader(
    [
      {
        sourceId: "operations",
        slug: "leads/acme-example",
        updatedAt: "2026-08-17T10:06:00.000Z",
      },
    ],
    { "leads/acme-example": [] },
  );

  const batch = await reconcileGBrain(
    { checkpoint, cutoff, sourceFingerprints: {} },
    source,
  );

  assert.equal(batch.outcome, "no_change");
  assert.deepEqual(batch.deferredCandidates, ["operations:leads/acme-example"]);
});

test("reconciliation fails without changing caller-owned checkpoint state", async () => {
  const sourceFingerprints = { "operations:students/alice-example": "old" };
  const source = {
    async listPagesUpdatedAfter() {
      throw new Error("GBrain unavailable");
    },
    async listRevisionSnapshots() {
      assert.fail("revision history must not run after listing fails");
    },
  };

  await assert.rejects(
    reconcileGBrain({ checkpoint, cutoff, sourceFingerprints }, source),
    /GBrain unavailable/,
  );
  assert.deepEqual(sourceFingerprints, {
    "operations:students/alice-example": "old",
  });
});

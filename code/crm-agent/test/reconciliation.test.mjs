import assert from "node:assert/strict";
import test from "node:test";

import { reconcileGBrain } from "../dist/reconciliation.js";

const CHECKPOINT = "2026-08-30T10:00:00.000Z";
const CUTOFF = "2026-08-30T10:05:00.000Z";

const FIRST_UPDATE_MS = Date.parse("2026-08-30T10:01:00.000Z");

function page(index, options = {}) {
  const updatedAt =
    options.updatedAt ??
    new Date(FIRST_UPDATE_MS + index * 100).toISOString();
  const truth = options.truth ?? `truth ${index}`;
  return {
    candidate: { sourceId: "crm", slug: `deal/${index}`, updatedAt },
    revisions: [
      {
        sourceId: "crm",
        slug: `deal/${index}`,
        versionId: "1",
        revisedAt: CHECKPOINT,
        compiledTruth: options.previousTruth ?? "previous truth",
        frontmatter: {},
      },
      {
        sourceId: "crm",
        slug: `deal/${index}`,
        versionId: "2",
        revisedAt: updatedAt,
        compiledTruth: truth,
        frontmatter: {},
      },
    ],
  };
}

function readerFor(pages) {
  const byIdentity = new Map(
    pages.map(entry => [
      `${entry.candidate.sourceId}:${entry.candidate.slug}`,
      entry.revisions,
    ]),
  );
  const calls = { listRevisionSnapshots: 0 };
  return {
    calls,
    async listPagesUpdatedAfter(_checkpoint, limit) {
      return pages.slice(0, limit).map(entry => entry.candidate);
    },
    async listRevisionSnapshots(candidate) {
      calls.listRevisionSnapshots += 1;
      return byIdentity.get(`${candidate.sourceId}:${candidate.slug}`) ?? [];
    },
  };
}

test("a page rewritten with identical content is not a delta", async () => {
  const reader = readerFor([
    page(1, { truth: "same", previousTruth: "same" }),
    page(2, { truth: "changed", previousTruth: "before" }),
  ]);

  const batch = await reconcileGBrain(
    { checkpoint: CHECKPOINT, cutoff: CUTOFF },
    reader,
  );

  assert.deepEqual(
    batch.deltas.map(delta => delta.slug),
    ["deal/2"],
  );
  assert.equal(batch.outcome, "changes");
});

test("a first revision with no predecessor is a delta", async () => {
  const created = {
    candidate: {
      sourceId: "crm",
      slug: "deal/new",
      updatedAt: "2026-08-30T10:01:00.000Z",
    },
    revisions: [
      {
        sourceId: "crm",
        slug: "deal/new",
        versionId: "1",
        revisedAt: "2026-08-30T10:01:00.000Z",
        compiledTruth: "first",
        frontmatter: {},
      },
    ],
  };

  const batch = await reconcileGBrain(
    { checkpoint: CHECKPOINT, cutoff: CUTOFF },
    readerFor([created]),
  );

  assert.deepEqual(
    batch.deltas.map(delta => delta.slug),
    ["deal/new"],
  );
});

test("a backlog is scanned in bounded passes that carry the checkpoint forward", async () => {
  const pages = Array.from({ length: 500 }, (_, index) => page(index));
  const reader = readerFor(pages);

  const batch = await reconcileGBrain(
    { checkpoint: CHECKPOINT, cutoff: CUTOFF },
    reader,
  );

  assert.equal(reader.calls.listRevisionSnapshots, 200);
  assert.equal(batch.deltas.length, 200);
  assert.equal(batch.cutoff, pages[199].candidate.updatedAt);
  assert.ok(batch.cutoff < CUTOFF);
});

test("a page too large for one pass still advances the checkpoint", async () => {
  const huge = "x".repeat(1_200_000);
  const pages = [
    page(1, { truth: huge }),
    page(2, { truth: "next pass" }),
  ];
  const reader = readerFor(pages);

  const batch = await reconcileGBrain(
    { checkpoint: CHECKPOINT, cutoff: CUTOFF },
    reader,
  );

  assert.deepEqual(
    batch.deltas.map(delta => delta.slug),
    ["deal/1"],
  );
  assert.equal(batch.cutoff, pages[0].candidate.updatedAt);
});

test("pages sharing the cutoff instant are never split across passes", async () => {
  const shared = "2026-08-30T10:01:30.000Z";
  const huge = "x".repeat(1_200_000);
  const pages = [
    page(1, { truth: huge, updatedAt: shared }),
    page(2, { truth: "twin", updatedAt: shared }),
    page(3, { truth: "later", updatedAt: "2026-08-30T10:02:00.000Z" }),
  ];

  const batch = await reconcileGBrain(
    { checkpoint: CHECKPOINT, cutoff: CUTOFF },
    readerFor(pages),
  );

  assert.deepEqual(
    batch.deltas.map(delta => delta.slug),
    ["deal/1", "deal/2"],
  );
  assert.equal(batch.cutoff, shared);
});

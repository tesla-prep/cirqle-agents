import { createHash } from "node:crypto";

type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | JsonObject;
export type JsonObject = { [key: string]: JsonValue };

export interface GBrainPageCandidate {
  sourceId: string;
  slug: string;
  updatedAt: string;
}

export interface GBrainRevisionSnapshot {
  sourceId: string;
  slug: string;
  versionId: string;
  revisedAt: string;
  compiledTruth: string;
  frontmatter: JsonObject;
}

export interface GBrainRevisionReader {
  listPagesUpdatedAfter(
    checkpoint: string,
    limit: number,
  ): Promise<GBrainPageCandidate[]>;
  listRevisionSnapshots(
    candidate: GBrainPageCandidate,
  ): Promise<GBrainRevisionSnapshot[]>;
}

/**
 * Pages read in one scan.
 *
 * A scan used to run until the corpus was exhausted. When the brain grew past
 * ~89k pages that produced a 91 MB activity result, Temporal rejected it
 * (payloads are capped at 2 MB), the scan retried from the same checkpoint,
 * and the retry re-read everything again — 5M `list_page_revisions` calls a
 * day, which filled the brain host's disk and took its database down with it.
 * Bounding the scan is what makes a backlog drain instead of loop: whatever
 * this pass does not reach, the next one picks up from the reported cutoff.
 */
const MAX_CANDIDATES_PER_SCAN = 200;

/**
 * Compiled truth carried in one batch. Pages are ~1 KB at the median but reach
 * 600 KB, so a page count alone does not bound the payload.
 */
const MAX_DELTA_BYTES_PER_SCAN = 1_000_000;

export interface GBrainReconciliationDelta extends GBrainRevisionSnapshot {
  deltaId: string;
  contentFingerprint: string;
}

export interface CrmReconciliationBatch {
  batchId: string;
  checkpoint: string;
  cutoff: string;
  outcome: "changes" | "no_change";
  deltas: GBrainReconciliationDelta[];
  deferredCandidates: string[];
}

export interface CrmReconciliationInput {
  checkpoint: string;
  cutoff: string;
}

function canonicalJson(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  return `{${Object.entries(value)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
    .join(",")}}`;
}

function stableId(prefix: string, ...parts: string[]): string {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part).update("\0");
  return `${prefix}_${hash.digest("hex")}`;
}

function sourceIdentity(sourceId: string, slug: string): string {
  return `${sourceId}:${slug}`;
}

function timestamp(value: string): number {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    throw new Error("GBrain returned an invalid revision timestamp.");
  }
  return parsed;
}

function newestFirst(
  left: GBrainRevisionSnapshot,
  right: GBrainRevisionSnapshot,
): number {
  const timeDifference = timestamp(right.revisedAt) - timestamp(left.revisedAt);
  return timeDifference || right.versionId.localeCompare(left.versionId);
}

function latestEligibleRevision(
  revisions: GBrainRevisionSnapshot[],
  checkpoint: number,
  cutoff: number,
): GBrainRevisionSnapshot | undefined {
  return revisions
    .filter(revision => {
      const revisedAt = timestamp(revision.revisedAt);
      return revisedAt > checkpoint && revisedAt <= cutoff;
    })
    .sort(newestFirst)[0];
}

/**
 * The revision this one replaced.
 *
 * A new revision does not mean new content — the projection rewrites a page
 * whenever its source is re-synced. Comparing against the revision immediately
 * before it is what separates "the page was touched" from "the page changed".
 * GBrain keeps the whole revision history, so this baseline is a read, not
 * state the workflow has to carry between scans.
 */
function replacedRevision(
  revisions: GBrainRevisionSnapshot[],
  current: GBrainRevisionSnapshot,
): GBrainRevisionSnapshot | undefined {
  return revisions
    .filter(revision => newestFirst(revision, current) > 0)
    .sort(newestFirst)[0];
}

function fingerprint(revision: GBrainRevisionSnapshot): string {
  return createHash("sha256")
    .update(revision.compiledTruth)
    .update("\0")
    .update(canonicalJson(revision.frontmatter))
    .digest("hex");
}

export async function reconcileGBrain(
  input: CrmReconciliationInput,
  reader: GBrainRevisionReader,
): Promise<CrmReconciliationBatch> {
  const checkpoint = timestamp(input.checkpoint);
  const cutoff = timestamp(input.cutoff);
  if (checkpoint >= cutoff) {
    throw new Error("CRM reconciliation cutoff must follow its checkpoint.");
  }

  // `updated_asc` order is what makes a partial scan resumable: the cutoff
  // this returns is the last page it reached, so the next scan starts there.
  const candidates = await reader.listPagesUpdatedAfter(
    input.checkpoint,
    MAX_CANDIDATES_PER_SCAN,
  );
  const uniqueCandidates = new Map<string, GBrainPageCandidate>();
  for (const candidate of candidates) {
    uniqueCandidates.set(
      sourceIdentity(candidate.sourceId, candidate.slug),
      candidate,
    );
  }

  const deltas: GBrainReconciliationDelta[] = [];
  const deferredCandidates: string[] = [];
  let scanned = 0;
  let deltaBytes = 0;
  let scanCutoff = input.cutoff;

  for (const [identity, candidate] of uniqueCandidates) {
    const updatedAt = timestamp(candidate.updatedAt);
    if (updatedAt > cutoff) break;
    // Stop on a whole timestamp, never inside one: the next scan resumes from
    // `updated_at` alone, so a page sharing the cutoff instant with one this
    // scan already took would otherwise never be read.
    if (
      (scanned >= MAX_CANDIDATES_PER_SCAN ||
        deltaBytes >= MAX_DELTA_BYTES_PER_SCAN) &&
      candidate.updatedAt !== scanCutoff
    ) {
      break;
    }

    scanned += 1;
    scanCutoff = candidate.updatedAt;
    const revisions = await reader.listRevisionSnapshots(candidate);
    const revision = latestEligibleRevision(revisions, checkpoint, cutoff);
    if (!revision) {
      deferredCandidates.push(identity);
      continue;
    }
    if (
      revision.sourceId !== candidate.sourceId ||
      revision.slug !== candidate.slug
    ) {
      throw new Error("GBrain revision identity does not match its candidate.");
    }

    const contentFingerprint = fingerprint(revision);
    const replaced = replacedRevision(revisions, revision);
    if (!replaced || fingerprint(replaced) !== contentFingerprint) {
      deltas.push({
        ...revision,
        deltaId: stableId(
          "gbrain_delta",
          revision.sourceId,
          revision.slug,
          revision.versionId,
          contentFingerprint,
        ),
        contentFingerprint,
      });
      deltaBytes += revision.compiledTruth.length;
    }
  }

  return {
    batchId: stableId("crm_scan", input.checkpoint, scanCutoff),
    checkpoint: input.checkpoint,
    cutoff: scanCutoff,
    outcome: deltas.length > 0 ? "changes" : "no_change",
    deltas,
    deferredCandidates,
  };
}

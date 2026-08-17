import { createHash } from "node:crypto";

export type JsonPrimitive = string | number | boolean | null;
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
  listPagesUpdatedAfter(checkpoint: string): Promise<GBrainPageCandidate[]>;
  listRevisionSnapshots(
    candidate: GBrainPageCandidate,
  ): Promise<GBrainRevisionSnapshot[]>;
}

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
  sourceFingerprints: Record<string, string>;
}

export interface CrmReconciliationInput {
  checkpoint: string;
  cutoff: string;
  sourceFingerprints: Record<string, string>;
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
    .sort((left, right) => {
      const timeDifference = timestamp(right.revisedAt) - timestamp(left.revisedAt);
      return timeDifference || right.versionId.localeCompare(left.versionId);
    })[0];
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

  const candidates = await reader.listPagesUpdatedAfter(input.checkpoint);
  const uniqueCandidates = new Map<string, GBrainPageCandidate>();
  for (const candidate of candidates) {
    uniqueCandidates.set(
      sourceIdentity(candidate.sourceId, candidate.slug),
      candidate,
    );
  }

  const deltas: GBrainReconciliationDelta[] = [];
  const deferredCandidates: string[] = [];
  const sourceFingerprints = { ...input.sourceFingerprints };

  for (const [identity, candidate] of [...uniqueCandidates.entries()].sort()) {
    const revision = latestEligibleRevision(
      await reader.listRevisionSnapshots(candidate),
      checkpoint,
      cutoff,
    );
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
    if (sourceFingerprints[identity] !== contentFingerprint) {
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
    }
    sourceFingerprints[identity] = contentFingerprint;
  }

  return {
    batchId: stableId("crm_scan", input.checkpoint, input.cutoff),
    checkpoint: input.checkpoint,
    cutoff: input.cutoff,
    outcome: deltas.length > 0 ? "changes" : "no_change",
    deltas,
    deferredCandidates,
    sourceFingerprints,
  };
}

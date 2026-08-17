export interface FinalProposalDecision {
  decisionId: string;
  proposalId: string;
  lineageId: string;
  proposalVersion: number;
  scheduled: boolean;
  decision: "approved" | "rejected";
  decidedAt: string;
}

export interface ApprovalReadiness {
  reviewedCount: number;
  sampleComplete: boolean;
  approvalRate: number | null;
  targetReached: boolean;
}

export function calculateApprovalReadiness(
  decisions: readonly FinalProposalDecision[],
): ApprovalReadiness {
  const latestByLineage = new Map<string, FinalProposalDecision>();
  for (const decision of decisions) {
    if (!decision.scheduled) continue;
    const current = latestByLineage.get(decision.lineageId);
    if (
      !current ||
      decision.proposalVersion > current.proposalVersion ||
      (decision.proposalVersion === current.proposalVersion &&
        Date.parse(decision.decidedAt) > Date.parse(current.decidedAt))
    ) {
      latestByLineage.set(decision.lineageId, decision);
    }
  }
  const window = [...latestByLineage.values()]
    .sort((left, right) => Date.parse(right.decidedAt) - Date.parse(left.decidedAt))
    .slice(0, 100);
  const approved = window.filter(decision => decision.decision === "approved").length;
  return {
    reviewedCount: window.length,
    sampleComplete: window.length === 100,
    approvalRate: window.length === 0 ? null : approved / window.length,
    targetReached: window.length === 100 && approved === 100,
  };
}

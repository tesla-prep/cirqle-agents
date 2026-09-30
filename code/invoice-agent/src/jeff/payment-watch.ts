import type { PaymentDraftProvider } from "../payment-draft-domain.js";
import type { DraftPaymentStatus } from "../payment-providers/draft-payment-status.js";
import type { JeffInvoiceApplication } from "./application.js";
import type { JeffTrackedDraft } from "./contracts.js";
import { stableKey } from "./identifiers.js";
import { JeffConflictError } from "./state.js";

// The watch reports what the bank said through the same provider-status
// command an external reporter would use, so validation, idempotency and the
// status callback to Jeff stay in one place.
const WATCH_CALLER = "invoice-agent-payment-watch";

export interface JeffDraftObservation {
  status: DraftPaymentStatus | "closed";
  observedAt: string;
  revision: number;
}

export function createJeffPaymentWatchActivities(dependencies: {
  application: Pick<JeffInvoiceApplication, "status" | "command">;
  readDraftPaymentStatus: (provider: PaymentDraftProvider, draftReference: string) => Promise<DraftPaymentStatus>;
}) {
  const { application, readDraftPaymentStatus } = dependencies;
  return {
    async readTrackedDraftStatus(draft: JeffTrackedDraft): Promise<JeffDraftObservation> {
      const current = await application.status(draft.submissionId, WATCH_CALLER, true);
      const observedAt = new Date().toISOString();
      const tracking = current.state === "awaiting_payment_status"
        && current.draft?.provider === draft.provider
        && current.draft.draftReference === draft.draftReference;
      return {
        status: tracking ? await readDraftPaymentStatus(draft.provider, draft.draftReference) : "closed",
        observedAt,
        revision: current.revision,
      };
    },

    // The workflow passes the same observation on every retry, so a retry
    // resumes the stored command instead of issuing a conflicting one.
    // Returns false when the submission changed meanwhile and must be re-read.
    async reportTrackedDraftStatus(
      draft: JeffTrackedDraft,
      observation: JeffDraftObservation & { status: "payment_sent" | "missing" },
    ): Promise<boolean> {
      try {
        await application.command(draft.submissionId, WATCH_CALLER, {
          action: "provider-status",
          input: {
            schemaVersion: "1",
            expectedRevision: observation.revision,
            idempotencyKey: stableKey("payment_watch", draft.submissionId, draft.draftReference, observation.status, observation.observedAt),
            provider: draft.provider,
            draftReference: draft.draftReference,
            status: observation.status,
            observedAt: observation.observedAt,
          },
        });
        return true;
      } catch (error) {
        if (!(error instanceof JeffConflictError)) throw error;
        return false;
      }
    },
  };
}

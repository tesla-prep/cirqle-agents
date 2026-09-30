import type { PaymentDraftProvider } from "../payment-draft-domain.js";
import { MercuryClient, MercuryClientError } from "./mercury/client.js";
import { loadMercuryDraftConfig } from "./mercury/config.js";
import { loadRevolutDraftConfig } from "./revolut/authentication.js";
import { RevolutClient } from "./revolut/client.js";
import { RevolutClientError } from "./revolut/client-error.js";
import { WiseClient, WiseClientError } from "./wise/client.js";
import { loadWiseDraftConfig } from "./wise/config.js";

// What the bank says about a draft we created: it still waits for approval or
// funding, it was paid, or it can no longer be paid (deleted, declined,
// cancelled, returned). Unknown bank states keep waiting; nothing is reported
// as paid unless the bank says so.
export type DraftPaymentStatus = "drafted" | "payment_sent" | "missing";

const REVOLUT_GONE = new Set(["REVERTED", "DECLINED", "CANCELLED", "FAILED", "DELETED"]);

export function revolutDraftPaymentStatus(states: readonly (string | undefined)[]): DraftPaymentStatus {
  if (states.length > 0 && states.every(state => state === "COMPLETED")) return "payment_sent";
  return states.some(state => state !== undefined && REVOLUT_GONE.has(state)) ? "missing" : "drafted";
}

const MERCURY_TRANSACTION_GONE = new Set(["cancelled", "failed", "reversed", "blocked"]);

export function mercuryDraftPaymentStatus(
  requestStatus: string | undefined,
  transactionStatuses: readonly (string | undefined)[],
): DraftPaymentStatus {
  if (requestStatus === "rejected" || requestStatus === "cancelled") return "missing";
  if (requestStatus !== "approved") return "drafted";
  if (transactionStatuses.includes("sent")) return "payment_sent";
  return transactionStatuses.length > 0
    && transactionStatuses.every(status => status !== undefined && MERCURY_TRANSACTION_GONE.has(status))
    ? "missing"
    : "drafted";
}

const WISE_GONE = new Set(["cancelled", "funds_refunded", "bounced_back", "charged_back"]);

export function wiseDraftPaymentStatus(transferStatus: string): DraftPaymentStatus {
  if (transferStatus === "outgoing_payment_sent") return "payment_sent";
  return WISE_GONE.has(transferStatus) ? "missing" : "drafted";
}

function draftNotFound(error: unknown): boolean {
  return (error instanceof RevolutClientError || error instanceof MercuryClientError || error instanceof WiseClientError)
    && error.status === 404;
}

// Only GET requests reach the bank.
export async function readDraftPaymentStatus(
  provider: PaymentDraftProvider,
  draftReference: string,
): Promise<DraftPaymentStatus> {
  try {
    switch (provider) {
      case "revolut": {
        const draft = await new RevolutClient(loadRevolutDraftConfig()).getPaymentDraft(draftReference);
        return revolutDraftPaymentStatus((draft.payments ?? []).map(payment => payment.state));
      }
      case "mercury": {
        const client = new MercuryClient(loadMercuryDraftConfig());
        const request = await client.getApprovalRequest(draftReference);
        const transactions = request.status === "approved" && request.accountId
          ? await client.listRequestTransactions(request.accountId, draftReference)
          : [];
        return mercuryDraftPaymentStatus(request.status, transactions.map(transaction => transaction.status));
      }
      case "wise":
        return wiseDraftPaymentStatus((await new WiseClient(loadWiseDraftConfig()).getTransfer(draftReference)).status);
    }
  } catch (error) {
    if (draftNotFound(error)) return "missing";
    throw error;
  }
}

import type { PaymentDraftDatabase } from '../database.js';
import {
  type CreateRevolutPaymentDraftRequest,
  type RevolutClient,
  type RevolutPaymentDraft,
} from './client.js';
import { RevolutDraftError, safeProviderRead } from './errors.js';
import { canonicalDecimal } from '../shared/invoice-payment-data.js';

export interface DraftReceiptRow {
  oauth_client_id: string;
  input_revision_id: string;
  input_fingerprint: string;
  request_fingerprint: string;
  status: 'creating' | 'created' | 'outcome_unknown';
  draft_id: string | null;
  updated_at: Date | string;
}

export async function reserveDraft(
  engine: PaymentDraftDatabase,
  clientId: string,
  revision: string,
  inputFingerprint: string,
  requestFingerprint: string,
): Promise<{ owned: boolean; row: DraftReceiptRow }> {
  return engine.transaction(async tx => {
    const inserted = await tx.executeRaw<DraftReceiptRow>(
      `INSERT INTO invoice_agent_revolut_draft_receipts
         (oauth_client_id, input_revision_id, input_fingerprint, request_fingerprint, status)
       VALUES ($1, $2, $3, $4, 'creating')
       ON CONFLICT (oauth_client_id, input_revision_id) DO NOTHING
       RETURNING oauth_client_id, input_revision_id, input_fingerprint, request_fingerprint, status, draft_id, updated_at`,
      [clientId, revision, inputFingerprint, requestFingerprint],
    );
    if (inserted[0]) return { owned: true, row: inserted[0] };
    const rows = await tx.executeRaw<DraftReceiptRow>(
      `SELECT oauth_client_id, input_revision_id, input_fingerprint, request_fingerprint, status, draft_id, updated_at
       FROM invoice_agent_revolut_draft_receipts
       WHERE oauth_client_id = $1 AND input_revision_id = $2 FOR UPDATE`,
      [clientId, revision],
    );
    if (!rows[0]) throw new RevolutDraftError('revolut_provider_error', 'Draft receipt reservation failed');
    return { owned: false, row: rows[0] };
  });
}

export async function loadDraftReceipt(
  engine: PaymentDraftDatabase,
  clientId: string,
  revision: string,
): Promise<DraftReceiptRow | null> {
  const rows = await engine.executeRaw<DraftReceiptRow>(
    `SELECT oauth_client_id, input_revision_id, input_fingerprint, request_fingerprint,
            status, draft_id, updated_at
     FROM invoice_agent_revolut_draft_receipts
     WHERE oauth_client_id = $1 AND input_revision_id = $2`,
    [clientId, revision],
  );
  return rows[0] ?? null;
}

export async function updateDraftReceipt(
  engine: PaymentDraftDatabase,
  clientId: string,
  revision: string,
  status: DraftReceiptRow['status'],
  draftId?: string,
): Promise<void> {
  await engine.executeRaw(
    `UPDATE invoice_agent_revolut_draft_receipts SET status = $3, draft_id = $4, updated_at = now()
     WHERE oauth_client_id = $1 AND input_revision_id = $2`,
    [clientId, revision, status, draftId ?? null],
  );
}

export function draftMatches(
  actual: RevolutPaymentDraft,
  expected: CreateRevolutPaymentDraftRequest,
  allowOmittedReceiverAccountId: boolean,
): boolean {
  if (actual.title !== expected.title || actual.payments?.length !== 1) return false;
  const actualPayment = actual.payments[0];
  const expectedPayment = expected.payments[0];
  if (!actualPayment || !expectedPayment) return false;
  const actualAmount = canonicalDecimal(String(actualPayment.amount ?? ''));
  const expectedAmount = canonicalDecimal(String(expectedPayment.amount));
  return actualPayment.account_id === expectedPayment.account_id
    && actualPayment.receiver?.counterparty_id === expectedPayment.receiver.counterparty_id
    && (actualPayment.receiver?.account_id === expectedPayment.receiver.account_id
      || (allowOmittedReceiverAccountId && !actualPayment.receiver?.account_id))
    && actualAmount === expectedAmount
    && actualPayment.currency === expectedPayment.currency
    && actualPayment.reference === expectedPayment.reference
    && (actualPayment.transfer_reason_code ?? undefined) === expectedPayment.transfer_reason_code;
}

export async function reconcileDraft(
  engine: PaymentDraftDatabase,
  client: RevolutClient,
  receipt: DraftReceiptRow,
  expected: CreateRevolutPaymentDraftRequest,
  allowOmittedReceiverAccountId: boolean,
): Promise<string> {
  const listed = await safeProviderRead(() => client.listPaymentDrafts());
  const candidates = listed.filter(draft => draft.title === expected.title);
  if (candidates.length !== 1 || !candidates[0]?.id) {
    await updateDraftReceipt(engine, receipt.oauth_client_id, receipt.input_revision_id, 'outcome_unknown', receipt.draft_id ?? undefined);
    throw new RevolutDraftError('revolut_draft_outcome_unknown', 'Draft creation outcome requires operator resolution');
  }
  const candidate = await safeProviderRead(() => client.getPaymentDraft(candidates[0]!.id));
  if (!draftMatches(candidate, expected, allowOmittedReceiverAccountId)) {
    await updateDraftReceipt(engine, receipt.oauth_client_id, receipt.input_revision_id, 'outcome_unknown', candidate.id);
    throw new RevolutDraftError('revolut_draft_outcome_unknown', 'Draft marker matched but canonical payment details did not');
  }
  await updateDraftReceipt(engine, receipt.oauth_client_id, receipt.input_revision_id, 'created', candidate.id);
  return candidate.id;
}

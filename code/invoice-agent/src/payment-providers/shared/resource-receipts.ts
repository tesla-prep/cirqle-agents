import type { PaymentDraftDatabase } from "../database.js";
import type { PaymentDraftProvider } from "../../payment-draft-domain.js";

export interface ProviderResourceReceipt {
  provider: PaymentDraftProvider;
  credential_owner: string;
  input_revision_id: string;
  input_fingerprint: string;
  request_fingerprint: string;
  idempotency_key: string;
  status: 'creating' | 'created' | 'outcome_unknown';
  resource_id: string | null;
  context_resource_id: string | null;
  updated_at: Date | string;
}

const RECEIPT_COLUMNS = `provider, credential_owner, input_revision_id, input_fingerprint,
  request_fingerprint, idempotency_key, status, resource_id, context_resource_id, updated_at`;

export async function reserveProviderResource(
  engine: PaymentDraftDatabase,
  input: {
    provider: PaymentDraftProvider;
    credentialOwner: string;
    revision: string;
    inputFingerprint: string;
    requestFingerprint: string;
    idempotencyKey: string;
  },
): Promise<{ owned: boolean; row: ProviderResourceReceipt }> {
  return engine.transaction(async tx => {
    const inserted = await tx.executeRaw<ProviderResourceReceipt>(
      `INSERT INTO invoice_agent_payment_draft_resource_receipts
         (provider, credential_owner, input_revision_id, input_fingerprint,
          request_fingerprint, idempotency_key, status)
       VALUES ($1, $2, $3, $4, $5, $6, 'creating')
       ON CONFLICT (provider, credential_owner, input_revision_id) DO NOTHING
       RETURNING ${RECEIPT_COLUMNS}`,
      [
        input.provider,
        input.credentialOwner,
        input.revision,
        input.inputFingerprint,
        input.requestFingerprint,
        input.idempotencyKey,
      ],
    );
    if (inserted[0]) return { owned: true, row: inserted[0] };
    const rows = await tx.executeRaw<ProviderResourceReceipt>(
      `SELECT ${RECEIPT_COLUMNS}
         FROM invoice_agent_payment_draft_resource_receipts
        WHERE provider = $1 AND credential_owner = $2 AND input_revision_id = $3
        FOR UPDATE`,
      [input.provider, input.credentialOwner, input.revision],
    );
    if (!rows[0]) throw new Error('Payment-draft receipt reservation failed');
    return { owned: false, row: rows[0] };
  });
}

export async function updateProviderReceipt(
  engine: PaymentDraftDatabase,
  receipt: Pick<ProviderResourceReceipt, 'provider' | 'credential_owner' | 'input_revision_id'>,
  status: ProviderResourceReceipt['status'],
  resourceId?: string,
  contextResourceId?: string,
): Promise<void> {
  await engine.executeRaw(
    `UPDATE invoice_agent_payment_draft_resource_receipts
        SET status = $4,
            resource_id = COALESCE($5, resource_id),
            context_resource_id = COALESCE($6, context_resource_id),
            updated_at = now()
      WHERE provider = $1 AND credential_owner = $2 AND input_revision_id = $3`,
    [
      receipt.provider,
      receipt.credential_owner,
      receipt.input_revision_id,
      status,
      resourceId ?? null,
      contextResourceId ?? null,
    ],
  );
}

export async function reclaimPreWriteProviderReservation(
  engine: PaymentDraftDatabase,
  receipt: Pick<ProviderResourceReceipt, 'provider' | 'credential_owner' | 'input_revision_id'>,
): Promise<ProviderResourceReceipt | null> {
  const rows = await engine.executeRaw<ProviderResourceReceipt>(
    `UPDATE invoice_agent_payment_draft_resource_receipts
        SET status = 'creating', updated_at = now()
      WHERE provider = $1 AND credential_owner = $2 AND input_revision_id = $3
        AND status = 'outcome_unknown'
        AND resource_id IS NULL
        AND context_resource_id IS NULL
      RETURNING ${RECEIPT_COLUMNS}`,
    [receipt.provider, receipt.credential_owner, receipt.input_revision_id],
  );
  return rows[0] ?? null;
}

export async function releaseProviderReservation(
  engine: PaymentDraftDatabase,
  receipt: Pick<ProviderResourceReceipt, 'provider' | 'credential_owner' | 'input_revision_id'>,
): Promise<void> {
  await engine.executeRaw(
    `DELETE FROM invoice_agent_payment_draft_resource_receipts
      WHERE provider = $1 AND credential_owner = $2 AND input_revision_id = $3
        AND status = 'creating'`,
    [receipt.provider, receipt.credential_owner, receipt.input_revision_id],
  );
}

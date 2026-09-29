import type { PaymentDraftProvider } from "../payment-draft-domain.js";
import type { PaymentDraftDatabase } from "./database.js";

// A bank keeps its draft receipt from the moment the write starts. Only a
// definitive rejection deletes it, so a remaining receipt means that bank
// created a draft for this invoice revision or may have.
export async function banksWithDraftReceipts(
  engine: PaymentDraftDatabase,
  inputRevisionId: string,
): Promise<PaymentDraftProvider[]> {
  const rows = await engine.executeRaw<{ provider: PaymentDraftProvider }>(
    `SELECT 'revolut' AS provider FROM invoice_agent_revolut_draft_receipts
      WHERE input_revision_id = $1
     UNION
     SELECT provider FROM invoice_agent_payment_draft_resource_receipts
      WHERE input_revision_id = $1`,
    [inputRevisionId],
  );
  return rows.map((row) => row.provider);
}

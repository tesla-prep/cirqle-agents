import {
  paymentLinkCommandSchema,
  paymentLinkCreationOutcomeSchema,
  type PaymentLinkCommand,
  type PaymentLinkCreationOutcome,
} from "./domain.js";
import type {
  PaymentLinkOperationStore,
  StoredPaymentLinkOperation,
} from "./payment-link-operation.js";
import {
  parsePostgresSafeInteger,
  PostgresStripeAgentDatabase,
  PostgresStripeAgentDatabaseError,
} from "./postgres-database.js";

interface OperationRow {
  command_json: PaymentLinkCommand;
  outcome_json: PaymentLinkCreationOutcome | null;
  attempted: boolean;
  retry_until_ms: string;
}

function operationStatus(
  outcome: PaymentLinkCreationOutcome,
): "unknown" | "created" | "failed" {
  return outcome.status;
}

export class PostgresPaymentLinkOperationStore
  implements PaymentLinkOperationStore
{
  constructor(private readonly database: PostgresStripeAgentDatabase) {}

  async withOperationLock<T>(
    operationId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    return await this.database.withAdvisoryLock(
      `stripe-payment-link-operation:${operationId}`,
      operation,
    );
  }

  async loadOrCreate(
    command: PaymentLinkCommand,
    retryUntilMs: number,
  ): Promise<StoredPaymentLinkOperation> {
    await this.database.query(
      `INSERT INTO stripe_payment_link_operations (
         operation_id, idempotency_key, command_json, status, retry_until
       ) VALUES ($1, $2, $3::jsonb, 'pending', to_timestamp($4 / 1000.0))
       ON CONFLICT DO NOTHING`,
      [
        command.operationId,
        command.idempotencyKey,
        JSON.stringify(command),
        retryUntilMs,
      ],
    );
    const result = await this.database.query<OperationRow>(
      `SELECT command_json, outcome_json, attempted_at IS NOT NULL AS attempted,
              floor(extract(epoch FROM retry_until) * 1000)::bigint AS retry_until_ms
         FROM stripe_payment_link_operations
        WHERE operation_id = $1`,
      [command.operationId],
    );
    const row = result.rows[0];
    if (!row) throw new PostgresStripeAgentDatabaseError();
    return {
      command: paymentLinkCommandSchema.parse(row.command_json),
      attempted: row.attempted,
      retryUntilMs: parsePostgresSafeInteger(row.retry_until_ms),
      ...(row.outcome_json
        ? { outcome: paymentLinkCreationOutcomeSchema.parse(row.outcome_json) }
        : {}),
    };
  }

  async markAttempted(operationId: string): Promise<void> {
    const result = await this.database.query(
      `UPDATE stripe_payment_link_operations
          SET attempted_at = COALESCE(attempted_at, now()), updated_at = now()
        WHERE operation_id = $1 AND status IN ('pending', 'unknown')`,
      [operationId],
    );
    if (result.rowCount !== 1) throw new PostgresStripeAgentDatabaseError();
  }

  async recordOutcome(
    operationId: string,
    outcomeInput: PaymentLinkCreationOutcome,
  ): Promise<void> {
    const outcome = paymentLinkCreationOutcomeSchema.parse(outcomeInput);
    const result = await this.database.query(
      `UPDATE stripe_payment_link_operations
          SET status = $2, outcome_json = $3::jsonb, updated_at = now()
        WHERE operation_id = $1
          AND status IN ('pending', 'unknown')`,
      [operationId, operationStatus(outcome), JSON.stringify(outcome)],
    );
    if (result.rowCount !== 1) throw new PostgresStripeAgentDatabaseError();
  }
}

import {
  Pool,
  type PoolClient,
  type QueryResultRow,
} from "pg";

type SqlValue = string | number | null;

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS invoice_agent_revolut_counterparty_receipts (
    recipient_fingerprint text PRIMARY KEY,
    status text NOT NULL CHECK (status IN ('creating', 'created', 'outcome_unknown')),
    counterparty_id text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS invoice_agent_revolut_draft_receipts (
    oauth_client_id text NOT NULL,
    input_revision_id text NOT NULL,
    input_fingerprint text NOT NULL,
    request_fingerprint text NOT NULL,
    status text NOT NULL CHECK (status IN ('creating', 'created', 'outcome_unknown')),
    draft_id text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (oauth_client_id, input_revision_id)
  );

  CREATE TABLE IF NOT EXISTS invoice_agent_payment_draft_resource_receipts (
    provider text NOT NULL CHECK (provider IN ('mercury', 'wise')),
    credential_owner text NOT NULL,
    input_revision_id text NOT NULL,
    input_fingerprint text NOT NULL,
    request_fingerprint text NOT NULL,
    idempotency_key text NOT NULL,
    status text NOT NULL CHECK (status IN ('creating', 'created', 'outcome_unknown')),
    resource_id text,
    quote_id text,
    context_resource_id text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (provider, credential_owner, input_revision_id),
    UNIQUE (provider, credential_owner, idempotency_key)
  );

  ALTER TABLE invoice_agent_payment_draft_resource_receipts
    ADD COLUMN IF NOT EXISTS context_resource_id text;

  UPDATE invoice_agent_payment_draft_resource_receipts
     SET context_resource_id = quote_id
   WHERE context_resource_id IS NULL AND quote_id IS NOT NULL;
`;

export interface PaymentDraftDatabase {
  executeRaw<Row extends QueryResultRow>(
    sql: string,
    values?: readonly SqlValue[],
  ): Promise<Row[]>;
  transaction<T>(
    operation: (database: PaymentDraftDatabase) => Promise<T>,
  ): Promise<T>;
}

class TransactionPaymentDraftDatabase implements PaymentDraftDatabase {
  constructor(private readonly client: PoolClient) {}

  async executeRaw<Row extends QueryResultRow>(
    sql: string,
    values: readonly SqlValue[] = [],
  ): Promise<Row[]> {
    return (await this.client.query<Row>(sql, [...values])).rows;
  }

  async transaction<T>(
    operation: (database: PaymentDraftDatabase) => Promise<T>,
  ): Promise<T> {
    return await operation(this);
  }
}

export class PostgresPaymentDraftDatabase implements PaymentDraftDatabase {
  private readonly pool: Pool;

  constructor(databaseUrl: string) {
    this.pool = new Pool({
      connectionString: databaseUrl,
      connectionTimeoutMillis: 10_000,
      idleTimeoutMillis: 30_000,
      max: 5,
    });
  }

  async initialize(): Promise<void> {
    await this.pool.query(SCHEMA_SQL);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async executeRaw<Row extends QueryResultRow>(
    sql: string,
    values: readonly SqlValue[] = [],
  ): Promise<Row[]> {
    return (await this.pool.query<Row>(sql, [...values])).rows;
  }

  async transaction<T>(
    operation: (database: PaymentDraftDatabase) => Promise<T>,
  ): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await operation(
        new TransactionPaymentDraftDatabase(client),
      );
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}

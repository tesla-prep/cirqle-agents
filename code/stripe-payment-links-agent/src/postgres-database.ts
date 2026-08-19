import {
  Pool,
  type QueryResult,
  type QueryResultRow,
} from "pg";

type SqlValue = string | number | null;

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS stripe_payment_link_operations (
    operation_id text PRIMARY KEY,
    idempotency_key text NOT NULL UNIQUE,
    command_json jsonb NOT NULL,
    status text NOT NULL CHECK (status IN ('pending', 'unknown', 'created', 'failed')),
    outcome_json jsonb,
    attempted_at timestamptz,
    retry_until timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (status <> 'pending' OR outcome_json IS NULL)
  );

  ALTER TABLE stripe_payment_link_operations
    ADD COLUMN IF NOT EXISTS attempted_at timestamptz;

  CREATE TABLE IF NOT EXISTS stripe_payment_link_deliveries (
    delivery_id text PRIMARY KEY,
    chat_id bigint NOT NULL,
    reply_to_message_id bigint NOT NULL,
    body text NOT NULL,
    status text NOT NULL CHECK (
      status IN ('pending', 'sending', 'delivered', 'operator_required', 'rejected')
    ),
    reservation_token uuid,
    telegram_message_id bigint,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  );
`;

export class PostgresStripeAgentDatabaseError extends Error {
  constructor() {
    super("The Stripe Payment Links operation store failed its contract.");
    this.name = "PostgresStripeAgentDatabaseError";
  }
}

export function parsePostgresSafeInteger(value: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new PostgresStripeAgentDatabaseError();
  }
  return parsed;
}

export class PostgresStripeAgentDatabase {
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

  async query<Row extends QueryResultRow>(
    sql: string,
    values: readonly SqlValue[] = [],
  ): Promise<QueryResult<Row>> {
    return await this.pool.query<Row>(sql, [...values]);
  }

  async withAdvisoryLock<T>(
    identity: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [
        identity,
      ]);
      return await operation();
    } finally {
      await client
        .query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [identity])
        .catch(() => undefined);
      client.release();
    }
  }
}

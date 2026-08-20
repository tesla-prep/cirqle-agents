import { Client } from "pg";

const UNAVAILABLE_REPORT_INTERVAL_MS = 60_000;

export type EmployeeMcpGrant =
  | { service: "crm"; scope: "crm.converse" }
  | { service: "invoice"; scope: "invoice" }
  | { service: "stripe"; scope: "stripe.converse" };

export type EmployeeMcpAccessRegistryOptions = {
  databaseUrl: string | undefined;
  grant: EmployeeMcpGrant;
  onUnavailable: (service: EmployeeMcpGrant["service"]) => void;
};

/** Owns the cross-service authorization query so every agent enforces one policy. */
export class EmployeeMcpAccessRegistry {
  private nextUnavailableReportAt = 0;

  constructor(private readonly options: EmployeeMcpAccessRegistryOptions) {}

  async findEntityId(tokenDigest: string): Promise<string | null> {
    if (!this.options.databaseUrl) return null;
    const client = new Client({ connectionString: this.options.databaseUrl });
    try {
      await client.connect();
      const result = await client.query<{ entity_id: string }>(
        `SELECT access.entity_id
           FROM entity_mcp_access access
           JOIN entity_mcp_credentials credential
             ON credential.entity_id = access.entity_id
           JOIN entities entity ON entity.entity_id = access.entity_id
          WHERE access.service = $2
            AND credential.token_digest = $1
            AND $3::text = ANY(access.scopes)
            AND entity.status = 'active'
            AND entity.entity_type = 'person'
            AND entity.attributes_json ->> 'role' = 'employee'`,
        [tokenDigest, this.options.grant.service, this.options.grant.scope],
      );
      this.nextUnavailableReportAt = 0;
      return result.rows[0]?.entity_id ?? null;
    } catch {
      this.reportUnavailable();
      return null;
    } finally {
      await client.end().catch(() => undefined);
    }
  }

  private reportUnavailable(): void {
    const now = Date.now();
    if (now < this.nextUnavailableReportAt) return;
    this.nextUnavailableReportAt = now + UNAVAILABLE_REPORT_INTERVAL_MS;
    this.options.onUnavailable(this.options.grant.service);
  }
}

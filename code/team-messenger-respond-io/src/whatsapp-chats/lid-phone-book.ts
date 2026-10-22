import { DatabaseSync } from "node:sqlite";

/**
 * The LID → number pairs the WhatsApp bridge has learned (`whatsmeow_lid_map`
 * in its database, mounted read-only: the bridge owns the file). Opened per
 * lookup, so a pair learned a minute ago is found.
 */
export class LidPhoneBook {
  constructor(private readonly databasePath: string) {}

  /** E.164, or undefined while the bridge does not know the number. */
  phoneOf(lid: string): string | undefined {
    const row = this.query("SELECT pn FROM whatsmeow_lid_map WHERE lid = ?", lid)[0];
    return row ? `+${String(row.pn).replace(/\D/g, "")}` : undefined;
  }

  private query(sql: string, parameter: string): Record<string, string | number | bigint | null | Uint8Array>[] {
    const database = new DatabaseSync(this.databasePath, { readOnly: true });
    try {
      return database.prepare(sql).all(parameter) as Record<string, string | number | bigint | null | Uint8Array>[];
    } finally {
      database.close();
    }
  }
}

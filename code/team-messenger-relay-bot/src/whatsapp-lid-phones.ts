import { DatabaseSync } from "node:sqlite";

export interface WhatsAppLidPhone {
  lid: string;
  /** E.164. */
  phone: string;
}

/**
 * WhatsApp shows many senders only by a hidden id (LID), so their Matrix ghost
 * is `@whatsapp_lid-<lid>` with no number. The bridge keeps the LID → number
 * pairs it has learned in `whatsmeow_lid_map`; Learning Center reads them to
 * recognise clients who write on WhatsApp. Opened read-only: the bridge owns
 * the database.
 */
export function readWhatsAppLidPhones(databasePath: string): WhatsAppLidPhone[] {
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const rows = database.prepare("SELECT lid, pn FROM whatsmeow_lid_map").all();
    return rows
      .map(row => ({ lid: String(row.lid), phone: `+${String(row.pn).replace(/\D/g, "")}` }))
      .filter(pair => /^\d+$/.test(pair.lid) && /^\+\d{8,15}$/.test(pair.phone));
  } finally {
    database.close();
  }
}

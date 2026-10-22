import { DatabaseSync } from "node:sqlite";

import type { MatrixRoomId } from "./matrix-ids.js";

/**
 * Which WhatsApp logins are members of a bridged chat, from the bridge's own
 * `user_portal` table: a group two numbers share is relayed through one that
 * is really in it. Opened read-only: the bridge owns the database.
 */
export function readWhatsAppPortalLogins(databasePath: string, room: MatrixRoomId): string[] {
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const rows = database
      .prepare(
        `SELECT up.login_id FROM user_portal up
         JOIN portal p ON p.bridge_id = up.bridge_id AND p.id = up.portal_id AND p.receiver = up.portal_receiver
         WHERE p.mxid = ?`,
      )
      .all(room);
    return rows.map(row => String(row.login_id));
  } finally {
    database.close();
  }
}

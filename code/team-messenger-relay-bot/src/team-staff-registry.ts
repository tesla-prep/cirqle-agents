import { z } from "zod";

import type { MatrixAppserviceClient } from "./matrix-client.js";
import type { MatrixUserId } from "./matrix-ids.js";
import { isServiceUser } from "./staff-membership.js";

const staffEventType = "com.cirqle.team_messenger.staff";
const staffSchema = z.object({ staff: z.array(z.string()) });

/** Directory uids; Keycloak SSO maps the uid onto the Matrix localpart. */
const staffLocalpartPattern = /^[a-z0-9._-]{1,64}$/;

/** The staff member's Matrix id, or undefined for a malformed name or a bridge/service account. */
export function staffUserId(localpart: string, serverName: string): MatrixUserId | undefined {
  if (!staffLocalpartPattern.test(localpart)) return undefined;
  const userId = `@${localpart}:${serverName}` as MatrixUserId;
  return isServiceUser(userId) ? undefined : userId;
}

/** Adds or removes one person, keeping the order of everyone else. */
export function withStaffMember(staff: MatrixUserId[], userId: MatrixUserId, granted: boolean): MatrixUserId[] {
  const others = staff.filter(entry => entry !== userId);
  return granted ? [...others, userId] : others;
}

/**
 * Who sees every connected account, kept as the relay bot's account data on
 * the homeserver. Directory changes it from the employee card. Until the first
 * change, the list is `TEAM_MESSENGER_STAFF` from the environment.
 */
export class TeamStaffRegistry {
  constructor(
    private readonly client: MatrixAppserviceClient,
    private readonly initialStaff: ReadonlySet<MatrixUserId>,
  ) {}

  async list(): Promise<MatrixUserId[]> {
    const stored = await this.client.ownAccountData(staffEventType);
    return stored === undefined
      ? [...this.initialStaff]
      : (staffSchema.parse(stored).staff as MatrixUserId[]);
  }

  async set(userId: MatrixUserId, granted: boolean): Promise<void> {
    await this.client.setOwnAccountData(staffEventType, {
      staff: withStaffMember(await this.list(), userId, granted),
    });
  }
}

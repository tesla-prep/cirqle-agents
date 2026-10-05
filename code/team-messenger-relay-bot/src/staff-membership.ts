import type { MatrixUserId } from "./matrix-ids.js";

type Membership = "join" | "invite" | "leave" | "ban" | "knock";

export interface RoomMember {
  userId: MatrixUserId;
  membership: Membership;
}

export interface StaffMembershipPlan {
  /** Staff the owner must invite before they can be joined. */
  invite: MatrixUserId[];
  /** Staff joined by the server admin so nobody has to accept an invite. */
  forceJoin: MatrixUserId[];
  /** Local people who are in the room without being staff (access revoked). */
  remove: MatrixUserId[];
}

const serviceLocalparts = /^@(account_|whatsapp_|telegram_|relay-bot:|whatsappbot:|telegrambot:)/;

/** Bridge bots, puppets of WhatsApp/Telegram contacts, account owners, this bot. */
export function isServiceUser(userId: MatrixUserId): boolean {
  return serviceLocalparts.test(userId);
}

export function planStaffMembership(
  members: RoomMember[],
  staff: ReadonlySet<MatrixUserId>,
  serverName: string,
): StaffMembershipPlan {
  const current = new Map(members.map(member => [member.userId, member.membership]));
  const plan: StaffMembershipPlan = { invite: [], forceJoin: [], remove: [] };
  for (const userId of staff) {
    const membership = current.get(userId);
    if (membership === "join" || membership === "ban") continue;
    if (membership !== "invite") plan.invite.push(userId);
    plan.forceJoin.push(userId);
  }
  for (const { userId, membership } of members) {
    const present = membership === "join" || membership === "invite";
    const local = userId.endsWith(`:${serverName}`);
    if (present && local && !staff.has(userId) && !isServiceUser(userId)) {
      plan.remove.push(userId);
    }
  }
  return plan;
}

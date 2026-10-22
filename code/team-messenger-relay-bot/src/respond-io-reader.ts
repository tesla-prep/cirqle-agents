import type { MatrixUserId } from "./matrix-ids.js";

/**
 * The Respond.io adapter's user (code/team-messenger-respond-io): joined to the
 * private chats of the inboxes in `TEAM_MESSENGER_RESPOND_IO_INBOXES`, so
 * managers read and answer those chats in Respond.io. Never in groups, and
 * never listed under «People» for anyone.
 */
export function respondIoReaderId(serverName: string): MatrixUserId {
  return `@respond-io:${serverName}` as MatrixUserId;
}

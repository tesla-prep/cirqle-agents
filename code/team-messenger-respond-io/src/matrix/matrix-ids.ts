export type MatrixUserId = string & { readonly brand: "MatrixUserId" };
export type MatrixRoomId = string & { readonly brand: "MatrixRoomId" };
export type MatrixEventId = string & { readonly brand: "MatrixEventId" };
/** `mxc://<server>/<media id>`, a file in the homeserver's media repository. */
export type MatrixContentUri = string & { readonly brand: "MatrixContentUri" };

/** The adapter's own user, which the relay bot joins to the connected inboxes' private chats. */
export function respondIoUserId(serverName: string): MatrixUserId {
  return `@respond-io:${serverName}` as MatrixUserId;
}

/** `@account_whatsapp_<name>`: the owner of one of our WhatsApp numbers (team-messenger-relay-bot). */
export function whatsAppAccountOwnerId(accountName: string, serverName: string): MatrixUserId {
  return `@account_whatsapp_${accountName}:${serverName}` as MatrixUserId;
}

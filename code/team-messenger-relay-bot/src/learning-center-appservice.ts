import type { MatrixAppserviceClient } from "./matrix-client.js";
import type { MatrixRoomId, MatrixUserId } from "./matrix-ids.js";

const appserviceId = "learning-center";

/** Learning Center's own user: joined to every chat like staff, so GBrain can index them. */
export function learningCenterReaderId(serverName: string): MatrixUserId {
  return `@${appserviceId}:${serverName}` as MatrixUserId;
}

/**
 * Learning Center's appservice registration on tuwunel:
 *
 *   @learning-center ──── joined to every chat ──────────> GBrain indexing reads them
 *   ?user_id=@<staff> ─── the employee who called the MCP ──> company MCP reads and sends as them
 *
 * tuwunel lets an appservice act as anyone its user namespace matches, including
 * users of other appservices, and a server admin can run admin commands. So the
 * namespace names exactly the current staff, never a server admin, and is
 * replaced on every staff change: revoking someone in Directory stops the MCP
 * from acting as them at once. `url: null` means the homeserver pushes nothing.
 */
export function learningCenterRegistration(input: {
  serverName: string;
  appserviceToken: string;
  homeserverToken: string;
  staff: readonly MatrixUserId[];
  serverAdmins: ReadonlySet<MatrixUserId>;
}): string {
  const users = input.staff
    .filter(userId => !input.serverAdmins.has(userId) && userId.endsWith(`:${input.serverName}`))
    // tuwunel matches namespaces case-insensitively; `(?-i)` keeps `@ANNA` from passing as `@anna`.
    .map(userId => `    - exclusive: false\n      regex: '(?-i)^${escapeRegex(userId)}$'\n`);
  return [
    `id: ${appserviceId}\n`,
    "url: null\n",
    `as_token: ${input.appserviceToken}\n`,
    `hs_token: ${input.homeserverToken}\n`,
    `sender_localpart: ${appserviceId}\n`,
    "rate_limited: false\n",
    "namespaces:\n",
    users.length ? `  users:\n${users.join("")}` : "  users: []\n",
  ].join("");
}

/**
 * Replaces the registration through the admin room. tuwunel refuses to register
 * an id that is still loaded, so the old one is unregistered first; the first
 * unregister after a fresh install just answers "not found".
 */
export async function registerLearningCenterAppservice(
  client: MatrixAppserviceClient,
  adminRoom: MatrixRoomId,
  relayBotId: MatrixUserId,
  registration: Omit<Parameters<typeof learningCenterRegistration>[0], "serverAdmins">,
): Promise<void> {
  const serverAdmins = new Set(
    (await client.members(adminRoom, relayBotId))
      .filter(member => member.membership === "join")
      .map(member => member.userId),
  );
  const yaml = learningCenterRegistration({ ...registration, serverAdmins });
  await client.sendText(adminRoom, `!admin appservices unregister ${appserviceId}`);
  await client.sendText(adminRoom, `!admin appservices register\n\`\`\`\n${yaml}\`\`\``);
}

/** Rust regex metacharacters; user ids only ever contain `.` of these, but escape them all. */
function escapeRegex(text: string): string {
  return text.replace(/[\\.+*?()|[\]{}^$#&\-~]/g, "\\$&");
}

import type { IncomingMessage, ServerResponse } from "node:http";

import { z } from "zod";

import { BridgeLoginError } from "../account-connection/bridge-provisioning-client.js";
import { bearerMatches, readBody } from "../account-connection/http-exchange.js";
import type { ContactBook } from "../contact-book.js";
import type { JsonObject } from "../matrix-client.js";
import type { MatrixRoomId, MatrixUserId } from "../matrix-ids.js";
import { staffUserId, type TeamStaffRegistry } from "../team-staff-registry.js";
import { ElementChatRefusal, type DirectoryUser, type ElementChats } from "./element-chats.js";

/**
 * nginx sends two client API calls here instead of to the homeserver:
 *
 *   POST /_matrix/client/v3/user_directory/search  homeserver's results + contacts of the person's inboxes
 *   POST /_matrix/client/v3/createRoom             a chat or group with contacts, or a public room as a
 *                                                  WhatsApp channel, is opened by the bridge; any other
 *                                                  room is created by the homeserver as asked
 *   POST /_matrix/client/unstable/com.cirqle/leave_group  {"room_id"}: the number leaves the WhatsApp
 *                                                  group for everyone (ElementChats.leaveGroup);
 *                                                  200 {} or an error with a message for people
 *   POST /_matrix/client/unstable/com.cirqle/phone_book  {"network", "account"}: the whole phone book of one
 *                                                  inbox the person reads, {"contacts": [{"user_id", "name", "number"}]},
 *                                                  as the @newchat_… users the search offers (ElementChats.phoneBook)
 *   POST /_matrix/client/unstable/com.cirqle/group_admin  {"room_id", "user_id", "admin"}: one of our numbers
 *                                                  that is an admin of the WhatsApp group makes the member
 *                                                  an admin or dismisses them (ElementChats.setGroupAdmin)
 *   POST /_matrix/client/unstable/com.cirqle/invite_link  {"room_id", "reset"?}: the WhatsApp invite link of a
 *                                                  group or community, {"link"}; `reset` makes a new one
 *                                                  (ElementChats.inviteLink)
 *   POST /_matrix/client/unstable/com.cirqle/contacts[/save|/delete|/editors]  the shared contact book
 *                                                  (handleContactBook below, contact-book.ts)
 *
 * Each request is passed on with the person's own token, so the homeserver
 * still decides who they are and what they may do.
 */
export async function handleClientApi(
  request: IncomingMessage,
  response: ServerResponse,
  options: ClientApiOptions,
): Promise<void> {
  const path = new URL(request.url ?? "/", "http://client").pathname;
  if (path === shareGroupHistoryPath && request.method === "POST") {
    await handleShareGroupHistory(request, response, options);
    return;
  }
  const body = request.method === "POST" ? await readBody(request, 1024 * 1024) : undefined;
  if (contactBookPaths.has(path) && body !== undefined) {
    await handleContactBook(request, response, path, body, options);
    return;
  }
  const userId = request.method === "POST" ? await whoAmI(request, options.homeserverUrl) : undefined;
  if (!userId || !body) {
    await passThrough(request, response, body, options.homeserverUrl);
    return;
  }
  const call: ClientCall = { request, response, body, userId, options };
  if (path === leaveGroupPath || path === groupAdminPath) {
    await handleGroupApi(call, path);
    return;
  }
  if (path === phoneBookPath) {
    await handlePhoneBook(call);
    return;
  }
  if (path === inviteLinkPath) {
    await handleInviteLink(call);
    return;
  }
  if (/\/user_directory\/search$/.test(path)) {
    await handlePeopleSearch(call);
    return;
  }
  if (/\/createRoom$/.test(path)) {
    await handleCreateRoom(call);
    return;
  }
  await passThrough(request, response, body, options.homeserverUrl);
}

export interface ClientApiOptions {
  homeserverUrl: string;
  serverName: string;
  chats: ElementChats;
  book: ContactBook;
  staff: TeamStaffRegistry;
  /** Learning Center's appservice token: its QBrain tools change the book for the employee named in `user_id`. */
  learningCenterToken: string;
}

const contactsPath = "/_matrix/client/unstable/com.cirqle/contacts";
const contactBookPaths = new Set([contactsPath, `${contactsPath}/save`, `${contactsPath}/delete`, `${contactsPath}/editors`]);
const saveContactSchema = z.object({ number: z.string(), name: z.string().max(200), previous_number: z.string().optional() });
const deleteContactSchema = z.object({ number: z.string() });
const editorsSchema = z.object({ editors: z.array(z.string()) });

/**
 * The shared contact book (contact-book.ts), from two callers:
 *
 *   CIRQLE Messenger, the person's token  staff read it; editors (Directory's Write on Messenger contacts) change it
 *   Learning Center, its appservice token  QBrain tools for `?user_id=` the employee, whose grant LC has checked;
 *                                          `/editors` {"editors": [uid, …]}: who has that Write, after every change
 *
 *   /contacts {}                                   → {"contacts": [{number, name, changed_by, changed_at}], "can_edit"}
 *   /contacts/save {number, name, previous_number?} → {"contact": …}; without previous_number it adds
 *   /contacts/delete {number}                       → {}
 */
async function handleContactBook(request: IncomingMessage, response: ServerResponse, path: string, body: string, options: ClientApiOptions): Promise<void> {
  const fromLearningCenter = bearerMatches(request, options.learningCenterToken);
  const json = JSON.parse(body || "{}") as JsonObject;
  if (path === `${contactsPath}/editors`) {
    const editors = editorsSchema.safeParse(json).data?.editors;
    if (!fromLearningCenter || !editors) {
      reply(response, 403, JSON.stringify({ errcode: "M_FORBIDDEN", error: "Only Learning Center sets who edits contacts" }));
      return;
    }
    await options.book.setEditors(editors.filter(uid => staffUserId(uid, options.serverName)));
    reply(response, 200, JSON.stringify({ editors: await options.book.editors() }));
    return;
  }
  const actingAs = new URL(request.url ?? "/", "http://client").searchParams.get("user_id") ?? "";
  const employee = staffUserId(actingAs.slice(1, actingAs.indexOf(":")), options.serverName);
  const userId = fromLearningCenter ? (employee === actingAs ? employee : undefined) : await whoAmI(request, options.homeserverUrl);
  if (!userId) {
    reply(response, fromLearningCenter ? 400 : 401, JSON.stringify({ errcode: fromLearningCenter ? "M_BAD_JSON" : "M_UNKNOWN_TOKEN", error: "Who is asking is not known" }));
    return;
  }
  try {
    if (!fromLearningCenter && !(await options.staff.list()).includes(userId)) throw new ElementChatRefusal("You don't have access to the messenger", 403);
    const canEdit = fromLearningCenter || (await options.book.canEdit(userId));
    if (path === contactsPath) {
      reply(response, 200, JSON.stringify({ contacts: await options.book.list(), can_edit: canEdit }));
      return;
    }
    if (!canEdit) throw new ElementChatRefusal("You can't change contacts", 403);
    if (path === `${contactsPath}/save`) {
      const input = saveContactSchema.parse(json);
      const contact = await options.book.save(userId, { number: input.number, name: input.name, previousNumber: input.previous_number });
      reply(response, 200, JSON.stringify({ contact }));
      return;
    }
    await options.book.remove(userId, deleteContactSchema.parse(json).number);
    reply(response, 200, "{}");
  } catch (error) {
    if (error instanceof z.ZodError) {
      reply(response, 400, JSON.stringify({ errcode: "M_BAD_JSON", error: "number and name are required" }));
      return;
    }
    refuse(response, error as Error, `contact book ${path} for ${userId}`);
  }
}

const leaveGroupPath = "/_matrix/client/unstable/com.cirqle/leave_group";
const groupAdminPath = "/_matrix/client/unstable/com.cirqle/group_admin";
const phoneBookPath = "/_matrix/client/unstable/com.cirqle/phone_book";
const phoneBookSchema = z.object({ network: z.enum(["whatsapp", "telegram"]), account: z.string() });
const groupAdminSchema = z.object({ room_id: z.string().startsWith("!"), user_id: z.string().startsWith("@"), admin: z.boolean() });
const inviteLinkPath = "/_matrix/client/unstable/com.cirqle/invite_link";
const inviteLinkSchema = z.object({ room_id: z.string().startsWith("!"), reset: z.boolean().default(false) });
const shareGroupHistoryPath = "/_matrix/client/unstable/com.cirqle/share_group_history";
const historyShareSchema = z.strictObject({
  room_id: z.string().regex(/^![^\s]+$/),
  user_id: z.string().regex(/^@[^:\s]+:[^\s]+$/),
  joined_at: z.int(),
});

/** A POST from a person the homeserver knows, to one of the routes below. */
interface ClientCall {
  request: IncomingMessage;
  response: ServerResponse;
  body: string;
  userId: MatrixUserId;
  options: ClientApiOptions;
}

/** A WhatsApp group: the number leaves it for everyone, or makes a member an admin or dismisses them. */
async function handleGroupApi({ response, body, userId, options }: ClientCall, path: string): Promise<void> {
  if (path === leaveGroupPath) {
    const room = z.object({ room_id: z.string().startsWith("!") }).safeParse(JSON.parse(body)).data?.room_id;
    if (!room) {
      reply(response, 400, JSON.stringify({ errcode: "M_BAD_JSON", error: "room_id is missing" }));
      return;
    }
    try {
      await options.chats.leaveGroup(userId, room as MatrixRoomId);
      reply(response, 200, "{}");
    } catch (error) {
      refuse(response, error as Error, `leaving ${room} for ${userId}`);
    }
    return;
  }
  const change = groupAdminSchema.safeParse(JSON.parse(body)).data;
  if (!change) {
    reply(response, 400, JSON.stringify({ errcode: "M_BAD_JSON", error: "room_id, user_id and admin are required" }));
    return;
  }
  try {
    await options.chats.setGroupAdmin(userId, change.room_id as MatrixRoomId, change.user_id as MatrixUserId, change.admin);
    reply(response, 200, "{}");
  } catch (error) {
    refuse(response, error as Error, `group admin ${change.admin} for ${change.user_id} in ${change.room_id} by ${userId}`);
  }
}

async function handleInviteLink({ response, body, userId, options }: ClientCall): Promise<void> {
  const request = inviteLinkSchema.safeParse(JSON.parse(body)).data;
  if (!request) {
    reply(response, 400, JSON.stringify({ errcode: "M_BAD_JSON", error: "room_id is missing" }));
    return;
  }
  try {
    const link = await options.chats.inviteLink(userId, request.room_id as MatrixRoomId, request.reset);
    reply(response, 200, JSON.stringify({ link }));
  } catch (error) {
    refuse(response, error as Error, `invite link of ${request.room_id} for ${userId}`);
  }
}

async function handleShareGroupHistory(request: IncomingMessage, response: ServerResponse, options: ClientApiOptions): Promise<void> {
  const auth = request.headers.authorization;
  const userId = auth && /^Bearer \S+$/i.test(auth)
    ? await whoAmI(request, options.homeserverUrl, false).catch(() => undefined)
    : undefined;
  if (!userId) {
    reply(response, 401, JSON.stringify({ errcode: auth ? "M_UNKNOWN_TOKEN" : "M_MISSING_TOKEN", error: "A valid Matrix access token is required" }));
    return;
  }
  const share = await readBody(request, 1024 * 1024)
    .then(body => historyShareSchema.safeParse(JSON.parse(body)).data)
    .catch(() => undefined);
  if (!share) {
    reply(response, 400, JSON.stringify({ errcode: "M_BAD_JSON", error: "room_id, user_id and an integer joined_at are required" }));
    return;
  }
  try {
    await options.chats.shareGroupHistory(userId, share.room_id as MatrixRoomId, share.user_id as MatrixUserId, share.joined_at);
    reply(response, 200, JSON.stringify({ sent: true }));
  } catch (error) {
    refuse(response, error instanceof BridgeLoginError ? new ElementChatRefusal(error.message, error.status) : error as Error);
  }
}

async function handlePhoneBook({ response, body, userId, options }: ClientCall): Promise<void> {
  const inbox = phoneBookSchema.safeParse(JSON.parse(body)).data;
  if (!inbox) {
    reply(response, 400, JSON.stringify({ errcode: "M_BAD_JSON", error: "network and account are required" }));
    return;
  }
  try {
    reply(response, 200, JSON.stringify({ contacts: await options.chats.phoneBook(userId, inbox.network, inbox.account) }));
  } catch (error) {
    refuse(response, error as Error, `phone book of ${inbox.network}/${inbox.account} for ${userId}`);
  }
}

/** The homeserver's results, then the contacts of the person's inboxes. */
async function handlePeopleSearch({ request, response, body, userId, options }: ClientCall): Promise<void> {
  const term = searchSchema.safeParse(JSON.parse(body)).data?.search_term ?? "";
  const [homeserver, contacts] = await Promise.all([
    forward(request, body, options.homeserverUrl),
    withTimeout(options.chats.search(userId, term), 10_000).catch((error: Error) => {
      console.error(`search for ${userId} failed`, error.message);
      return [] as DirectoryUser[];
    }),
  ]);
  const results = homeserverResultsSchema.safeParse(JSON.parse(homeserver.text || "{}"));
  if (!homeserver.ok || !results.success || !contacts.length) {
    reply(response, homeserver.status, homeserver.text);
    return;
  }
  reply(response, 200, JSON.stringify({ ...results.data, results: [...results.data.results, ...contacts] }));
}

/** The bridge opens a chat with contacts or a WhatsApp channel; any other room the homeserver creates as asked. */
async function handleCreateRoom({ request, response, body, userId, options }: ClientCall): Promise<void> {
  const room = createRoomSchema.safeParse(JSON.parse(body));
  if (!room.success) {
    await passThrough(request, response, body, options.homeserverUrl);
    return;
  }
  try {
    const outcome = await options.chats.openRoom(userId, {
      invite: room.data.invite ?? [],
      isDirect: room.data.is_direct ?? false,
      isPublic: room.data.visibility === "public" || room.data.preset === "public_chat",
      name: room.data.name,
      parentSpace: room.data.initial_state?.find(event => event.type === "m.space.parent")?.state_key,
    });
    if (outcome.kind === "opened") {
      reply(response, 200, JSON.stringify({ room_id: outcome.room }));
      return;
    }
    const created = await forward(request, outcome.privately ? privateRoomBody(body) : body, options.homeserverUrl);
    reply(response, created.status, created.text, created.contentType);
    const createdRoom = z.object({ room_id: z.string() }).safeParse(created.ok ? JSON.parse(created.text) : undefined).data;
    if (outcome.afterCreate && createdRoom) {
      void outcome.afterCreate(createdRoom.room_id as MatrixRoomId).catch((error: Error) =>
        console.error(`${createdRoom.room_id}: after creating it for ${userId}`, error.message),
      );
    }
  } catch (error) {
    refuse(response, error as Error, `createRoom for ${userId}`);
  }
}

/** A refusal is shown to the person as is; anything else is answered in general terms. */
function refuse(response: ServerResponse, error: Error, what?: string): void {
  const refused = error instanceof ElementChatRefusal || error instanceof BridgeLoginError;
  if (!refused && what) console.error(`${what} failed`, error);
  const status = error instanceof ElementChatRefusal ? error.status : refused ? 400 : 500;
  const errcode = status === 403 ? "M_FORBIDDEN" : status === 404 ? "M_NOT_FOUND" : "M_UNKNOWN";
  reply(response, status, JSON.stringify({ errcode, error: refused ? error.message : "Something went wrong. Try again later." }));
}

/** Element's «public room» request, as a private room: no directory entry, no address, invite only. */
export function privateRoomBody(body: string): string {
  const room = JSON.parse(body) as JsonObject;
  delete room.visibility;
  delete room.room_alias_name;
  room.preset = "private_chat";
  if (Array.isArray(room.initial_state)) {
    room.initial_state = room.initial_state.filter(event => {
      const type = event && typeof event === "object" && !Array.isArray(event) ? event.type : undefined;
      return typeof type !== "string" || !publicStateTypes.has(type);
    });
  }
  return JSON.stringify(room);
}

/** State that would open a room to anyone: who may join, guests, readable history. */
const publicStateTypes = new Set(["m.room.join_rules", "m.room.guest_access", "m.room.history_visibility"]);

const searchSchema = z.object({ search_term: z.string() });
const homeserverResultsSchema = z.object({ results: z.array(z.unknown()), limited: z.boolean().optional() }).loose();
const createRoomSchema = z.object({
  invite: z.array(z.string()).optional(),
  is_direct: z.boolean().optional(),
  name: z.string().optional(),
  visibility: z.string().optional(),
  preset: z.string().optional(),
  /** Element puts the space a room is created in here, as `m.space.parent`. */
  initial_state: z.array(z.object({ type: z.string(), state_key: z.string().optional() }).loose()).optional(),
});

async function whoAmI(request: IncomingMessage, homeserverUrl: string, allowActingAs = true): Promise<MatrixUserId | undefined> {
  const authorization = request.headers.authorization;
  if (!authorization) return undefined;
  // An appservice acting as one of its users names them in `user_id`; the homeserver checks it.
  const actingAs = allowActingAs ? new URL(request.url ?? "/", "http://client").searchParams.get("user_id") : null;
  const query = actingAs ? `?user_id=${encodeURIComponent(actingAs)}` : "";
  const response = await fetch(`${homeserverUrl}/_matrix/client/v3/account/whoami${query}`, {
    headers: { Authorization: authorization },
    signal: AbortSignal.timeout(10_000),
  }).catch(() => undefined);
  if (!response?.ok) return undefined;
  return z.object({ user_id: z.string() }).safeParse(await response.json()).data?.user_id as MatrixUserId | undefined;
}

async function forward(
  request: IncomingMessage,
  body: string | undefined,
  homeserverUrl: string,
): Promise<{ ok: boolean; status: number; text: string; contentType: string }> {
  const headers: Record<string, string> = {};
  if (request.headers.authorization) headers.Authorization = request.headers.authorization;
  if (request.headers["content-type"]) headers["Content-Type"] = request.headers["content-type"];
  const response = await fetch(`${homeserverUrl}${request.url ?? "/"}`, {
    method: request.method ?? "GET",
    headers,
    ...(body !== undefined ? { body } : {}),
    signal: AbortSignal.timeout(120_000),
  });
  return {
    ok: response.ok,
    status: response.status,
    text: await response.text(),
    contentType: response.headers.get("content-type") ?? "application/json",
  };
}

async function passThrough(request: IncomingMessage, response: ServerResponse, body: string | undefined, homeserverUrl: string): Promise<void> {
  const answer = await forward(request, body, homeserverUrl);
  reply(response, answer.status, answer.text, answer.contentType);
}

/** Element runs on another origin, so every answer carries the CORS headers the Matrix spec asks for. */
function reply(response: ServerResponse, status: number, text: string, contentType = "application/json"): void {
  response
    .writeHead(status, {
      "Content-Type": contentType,
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "X-Requested-With, Content-Type, Authorization",
    })
    .end(text);
}

function withTimeout<Value>(work: Promise<Value>, ms: number): Promise<Value> {
  return Promise.race([
    work,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms).unref()),
  ]);
}

import type { IncomingMessage, ServerResponse } from "node:http";

import { z } from "zod";

import { BridgeLoginError } from "../account-connection/bridge-provisioning-client.js";
import { readBody } from "../account-connection/http-exchange.js";
import type { MatrixRoomId, MatrixUserId } from "../matrix-ids.js";
import { ElementChatRefusal, type DirectoryUser, type ElementChats } from "./element-chats.js";

/**
 * nginx sends two client API calls here instead of to the homeserver:
 *
 *   POST /_matrix/client/v3/user_directory/search  homeserver's results + contacts of the person's inboxes
 *   POST /_matrix/client/v3/createRoom             a chat or group with contacts, or a public room as a
 *                                                  WhatsApp channel, is opened by the bridge; any other
 *                                                  room is created by the homeserver as asked
 *
 * Each request is passed on with the person's own token, so the homeserver
 * still decides who they are and what they may do.
 */
export async function handleClientApi(
  request: IncomingMessage,
  response: ServerResponse,
  options: { homeserverUrl: string; chats: ElementChats },
): Promise<void> {
  const path = new URL(request.url ?? "/", "http://client").pathname;
  const body = request.method === "POST" ? await readBody(request, 1024 * 1024) : undefined;
  const pass = () => passThrough(request, response, body, options.homeserverUrl);
  const userId = request.method === "POST" ? await whoAmI(request, options.homeserverUrl) : undefined;
  if (!userId || !body) {
    await pass();
    return;
  }
  if (/\/user_directory\/search$/.test(path)) {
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
    return;
  }
  if (/\/createRoom$/.test(path)) {
    const room = createRoomSchema.safeParse(JSON.parse(body));
    if (!room.success) {
      await pass();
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
      const created = await forward(request, body, options.homeserverUrl);
      reply(response, created.status, created.text, created.contentType);
      const createdRoom = z.object({ room_id: z.string() }).safeParse(created.ok ? JSON.parse(created.text) : undefined).data;
      if (outcome.afterCreate && createdRoom) {
        void outcome.afterCreate(createdRoom.room_id as MatrixRoomId).catch((error: Error) =>
          console.error(`${createdRoom.room_id}: after creating it for ${userId}`, error.message),
        );
      }
    } catch (error) {
      const refused = error instanceof ElementChatRefusal || error instanceof BridgeLoginError;
      if (!refused) console.error(`createRoom for ${userId} failed`, error);
      reply(response, refused ? 400 : 500, JSON.stringify({ errcode: "M_UNKNOWN", error: refused ? error.message : "Не получилось открыть чат" }));
    }
    return;
  }
  await pass();
}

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

async function whoAmI(request: IncomingMessage, homeserverUrl: string): Promise<MatrixUserId | undefined> {
  const authorization = request.headers.authorization;
  if (!authorization) return undefined;
  // An appservice acting as one of its users names them in `user_id`; the homeserver checks it.
  const actingAs = new URL(request.url ?? "/", "http://client").searchParams.get("user_id");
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

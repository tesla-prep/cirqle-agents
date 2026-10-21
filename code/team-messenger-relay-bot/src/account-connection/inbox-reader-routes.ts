import type { IncomingMessage, ServerResponse } from "node:http";

import { z } from "zod";

import type { ConnectedAccountRegistry } from "../connected-account-registry.js";
import { inboxIdOf, type InboxId, type InboxReaderRegistry } from "../inbox-readers.js";
import type { MatrixUserId } from "../matrix-ids.js";
import { staffUserId } from "../team-staff-registry.js";
import { readBody, sendJson } from "./http-exchange.js";

export interface InboxReaderRoutesOptions {
  serverName: string;
  registry: ConnectedAccountRegistry;
  readers: InboxReaderRegistry;
  /** Called after a list changes, so people join or leave the inbox's chats right away. */
  onReadersChanged: () => void;
}

/**
 * Directory's API for who reads which inbox (bearer token checked by the caller).
 * Both PUTs take the whole list and can be repeated:
 *
 *   GET /api/inboxes                                       every inbox with its readers
 *   PUT /api/staff/<uid>/inboxes {inboxes: ["telegram/<name>", …]}   the inboxes this person reads
 *   PUT /api/inboxes/<bridge>/<name>/readers {readers: [uid, …]}    who reads this inbox
 *
 * Returns false for any other path.
 */
export async function handleInboxReaderApi(
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  options: InboxReaderRoutesOptions,
): Promise<boolean> {
  const personRoute = path.match(/^\/api\/staff\/([^/]+)\/inboxes$/);
  const inboxRoute = path.match(/^\/api\/inboxes\/(whatsapp|telegram)\/([^/]+)\/readers$/);
  if (path !== "/api/inboxes" && !personRoute && !inboxRoute) return false;

  const accounts = await options.registry.list();
  const inboxes = accounts.map(account => inboxIdOf(account.bridge.name, account.accountName));
  if (path === "/api/inboxes" && request.method === "GET") {
    const readers = await options.readers.readers(inboxes);
    sendJson(response, 200, {
      inboxes: accounts.map((account, index) => ({
        bridge: account.bridge.name,
        accountName: account.accountName,
        displayName: account.displayName,
        readers: (readers.get(inboxes[index]!) ?? []).map(uidOf),
      })),
    });
    return true;
  }

  const userId = personRoute ? staffUserId(personRoute[1] ?? "", options.serverName) : undefined;
  if (userId && request.method === "PUT") {
    const body = personInboxesSchema.parse(JSON.parse((await readBody(request)) || "{}"));
    const unknown = body.inboxes.filter(inbox => !inboxes.includes(inbox as InboxId));
    if (unknown.length) {
      sendJson(response, 404, { error: "unknown inbox", inboxes: unknown });
      return true;
    }
    await options.readers.setInboxesOf(userId, inboxes, new Set(body.inboxes as InboxId[]));
    console.log(`${userId} reads ${body.inboxes.join(" ") || "no inboxes"}, set by Directory`);
    options.onReadersChanged();
    const readers = await options.readers.readers(inboxes);
    sendJson(response, 200, { inboxes: inboxes.filter(inbox => readers.get(inbox)?.includes(userId)) });
    return true;
  }

  const inbox = inboxRoute && inboxIdOf(inboxRoute[1] as "whatsapp" | "telegram", inboxRoute[2] ?? "");
  if (inbox && inboxes.includes(inbox) && request.method === "PUT") {
    const body = inboxReadersSchema.parse(JSON.parse((await readBody(request)) || "{}"));
    const readers = body.readers.map(uid => staffUserId(uid, options.serverName));
    if (readers.some(reader => !reader)) {
      sendJson(response, 400, { error: "invalid uid", readers: body.readers.filter((_, index) => !readers[index]) });
      return true;
    }
    await options.readers.setReaders(inbox, readers as MatrixUserId[]);
    console.log(`${inbox} read by ${body.readers.join(" ") || "nobody"}, set by Directory`);
    options.onReadersChanged();
    sendJson(response, 200, { readers: ((await options.readers.readers([inbox])).get(inbox) ?? []).map(uidOf) });
    return true;
  }

  sendJson(response, 404, { error: "not found" });
  return true;
}

function uidOf(userId: MatrixUserId): string {
  return userId.slice(1, userId.indexOf(":"));
}

const personInboxesSchema = z.object({ inboxes: z.array(z.string()).max(500) });
const inboxReadersSchema = z.object({ readers: z.array(z.string()).max(500) });

import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import {
  accountOwnerInvites,
  contactInvites,
  appserviceTransactionSchema,
  ephemeralEvents,
  type AppserviceEvent,
  type EphemeralEvent,
  type MembershipInvite,
} from "./appservice-transaction.js";

/**
 * Receives events from the homeserver (Matrix Application Service API) and
 * hands invites for account owners to `onInvite`, then every event to
 * `onEvent` and every receipt or typing notice to `onEphemeral` without
 * waiting for them, so slow work never holds the transaction.
 * Failures are logged and the transaction is still acknowledged; periodic
 * reconciliation repairs misses.
 */
export function startAppserviceServer(options: {
  host: string;
  port: number;
  homeserverToken: string;
  onInvite: (invite: MembershipInvite) => Promise<void>;
  /** A contact invited in Element; handled without holding the transaction, since it may wait for more invites. */
  onContactInvite: (invite: MembershipInvite & { isDirect: boolean }) => void;
  onEvent: (event: AppserviceEvent) => void;
  /** Read receipts and typing in rooms the appservice's users are in. */
  onEphemeral: (event: EphemeralEvent) => void;
}): Server {
  const handledTransactions = new Set<string>();
  const server = createServer((request, response) => {
    handle(request, response).catch(error => {
      console.error("appservice request failed", error);
      reply(response, 500, { errcode: "M_UNKNOWN" });
    });
  });

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!authorized(request, options.homeserverToken)) {
      reply(response, 403, { errcode: "M_FORBIDDEN" });
      return;
    }
    const path = new URL(request.url ?? "/", "http://appservice").pathname;
    const transaction = path.match(/^\/_matrix\/app\/v1\/transactions\/([^/]+)$/);
    if (request.method === "PUT" && transaction?.[1]) {
      const transactionId = decodeURIComponent(transaction[1]);
      const body = appserviceTransactionSchema.parse(JSON.parse(await readBody(request)));
      // tuwunel derives the id from the content, so the same typing notice a second
      // time comes with an id already seen: receipts and typing are always handled.
      for (const event of ephemeralEvents(body)) options.onEphemeral(event);
      if (!handledTransactions.has(transactionId)) {
        for (const invite of accountOwnerInvites(body)) {
          await options.onInvite(invite).catch(error => console.error("invite failed", invite, error));
        }
        for (const invite of contactInvites(body)) options.onContactInvite(invite);
        for (const event of body.events) options.onEvent(event);
        handledTransactions.add(transactionId);
        if (handledTransactions.size > 1000) handledTransactions.clear();
      }
      reply(response, 200, {});
    } else if (request.method === "POST" && path === "/_matrix/app/v1/ping") {
      reply(response, 200, {});
    } else {
      reply(response, 404, { errcode: "M_NOT_FOUND" });
    }
  }

  return server.listen(options.port, options.host);
}

function authorized(request: IncomingMessage, homeserverToken: string): boolean {
  const header = request.headers.authorization ?? "";
  const token = header.startsWith("Bearer ")
    ? header.slice(7)
    : (new URL(request.url ?? "/", "http://appservice").searchParams.get("access_token") ?? "");
  const expected = Buffer.from(homeserverToken);
  const received = Buffer.from(token);
  return expected.length === received.length && timingSafeEqual(expected, received);
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function reply(response: ServerResponse, status: number, body: Record<string, string>): void {
  if (response.headersSent) return;
  response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
}

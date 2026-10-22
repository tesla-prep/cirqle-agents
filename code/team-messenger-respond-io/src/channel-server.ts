import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";

import type { ChatsToRespondIo } from "./chats-to-respond-io.js";
import type { RespondIoAdapterConfiguration } from "./config.js";
import type { AdapterMatrixClient } from "./matrix/adapter-matrix-client.js";
import { appserviceTransactionSchema } from "./matrix/appservice-transaction.js";
import { openFileLink } from "./media-links.js";
import { sendManagerMessage } from "./managers-to-whatsapp.js";
import type { WhatsAppChatDirectory } from "./whatsapp-chats/whatsapp-chat-directory.js";

/**
 * One port, three callers:
 *
 *   homeserver  PUT  /_matrix/app/v1/transactions/<id>   (hs_token)   chat events and receipts
 *   Respond.io  POST <public path>/message                (API token)  a manager's message
 *   Respond.io  GET  <public path>/files/<signed link>    (signature)  a chat file, until the link expires
 *
 * nginx exposes only the public path; the appservice routes stay on the Docker network.
 */
export function startChannelServer(
  configuration: RespondIoAdapterConfiguration,
  chats: WhatsAppChatDirectory,
  client: AdapterMatrixClient,
  forwarder: ChatsToRespondIo,
): Server {
  const handledTransactions = new Set<string>();
  const publicPath = configuration.publicUrl.pathname;

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const path = new URL(request.url ?? "/", "http://adapter").pathname;
    const transaction = path.match(/^\/_matrix\/app\/v1\/transactions\/([^/]+)$/);
    if (path.startsWith("/_matrix/app/") && !homeserverAuthorized(request, configuration.homeserverToken)) {
      reply(response, 403, { errcode: "M_FORBIDDEN" });
    } else if (request.method === "PUT" && transaction?.[1]) {
      const id = decodeURIComponent(transaction[1]);
      // Marked first: a homeserver retry while Respond.io is slow must not post the same events twice.
      if (!handledTransactions.has(id)) {
        handledTransactions.add(id);
        if (handledTransactions.size > 1000) handledTransactions.clear();
        await forwarder.handle(appserviceTransactionSchema.parse(JSON.parse(await readBody(request))));
      }
      reply(response, 200, {});
    } else if (request.method === "POST" && path === "/_matrix/app/v1/ping") {
      reply(response, 200, {});
    } else if (request.method === "POST" && path === `${publicPath}/message`) {
      const outcome = await sendManagerMessage(configuration, chats, client, request.headers.authorization, await readBody(request));
      if (outcome.status !== 200) console.log(`message from Respond.io refused: ${outcome.status} ${outcome.body.error}`);
      reply(response, outcome.status, outcome.body);
    } else if (request.method === "GET" && path.startsWith(`${publicPath}/files/`)) {
      await serveFile(path.slice(`${publicPath}/files/`.length), response);
    } else {
      reply(response, 404, { error: "not found" });
    }
  }

  async function serveFile(token: string, response: ServerResponse): Promise<void> {
    const file = openFileLink(token, configuration.fileLinkSecret, new Date());
    if (!file) return reply(response, 404, { error: "not found" });
    const media = await client.download(file.uri);
    if (!media.ok || !media.body) return reply(response, 404, { error: "not found" });
    response.writeHead(200, {
      "Content-Type": file.mimeType ?? media.headers.get("content-type") ?? "application/octet-stream",
      "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(file.fileName)}`,
      "Cache-Control": "private, no-store",
      ...(media.headers.get("content-length") ? { "Content-Length": media.headers.get("content-length") ?? "" } : {}),
    });
    Readable.fromWeb(media.body as NodeReadableStream<Uint8Array>).pipe(response);
  }

  return createServer((request, response) => {
    handle(request, response).catch(error => {
      console.error(`${request.method} ${request.url?.split("?")[0]} failed`, error instanceof Error ? error.message : error);
      reply(response, 500, { error: "failed" });
    });
  }).listen(configuration.listen.port, configuration.listen.host);
}

function homeserverAuthorized(request: IncomingMessage, homeserverToken: string): boolean {
  const header = request.headers.authorization ?? "";
  const token = header.startsWith("Bearer ")
    ? header.slice(7)
    : (new URL(request.url ?? "/", "http://adapter").searchParams.get("access_token") ?? "");
  const expected = Buffer.from(homeserverToken);
  const received = Buffer.from(token);
  return expected.length === received.length && timingSafeEqual(expected, received);
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function reply(response: ServerResponse, status: number, body: object): void {
  if (response.headersSent) return;
  response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
}

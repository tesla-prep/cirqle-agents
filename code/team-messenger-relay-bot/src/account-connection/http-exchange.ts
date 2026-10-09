import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

/** Directory's bearer token, compared in constant time. */
export function bearerMatches(request: IncomingMessage, token: string): boolean {
  const received = Buffer.from((request.headers.authorization ?? "").replace(/^Bearer /, ""));
  const expected = Buffer.from(token);
  return received.length === expected.length && timingSafeEqual(received, expected);
}

/** Request bodies are small JSON; a teacher's photo is the largest (about 2.7 MB as base64). */
export async function readBody(request: IncomingMessage, maxBytes = 16 * 1024): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) throw new Error("request body too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function sendJson(response: ServerResponse, status: number, body: object): void {
  send(response, status, "application/json", JSON.stringify(body));
}

export function send(response: ServerResponse, status: number, contentType: string, body: string): void {
  if (response.headersSent) return;
  response
    .writeHead(status, {
      "Content-Type": contentType,
      "Cache-Control": "no-store",
      // The link itself is the credential; keep it out of other sites' logs.
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy":
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:",
    })
    .end(body);
}

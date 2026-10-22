import { randomUUID } from "node:crypto";

import { z } from "zod";

import type { RoomStateEvent } from "../whatsapp-chats/whatsapp-chat.js";
import type { MatrixContentUri, MatrixEventId, MatrixRoomId, MatrixUserId } from "./matrix-ids.js";

export type MatrixMessageContent = Record<string, string | number | Record<string, string | number>>;

/** Client-server calls as the adapter's user, with the adapter's appservice token. */
export class AdapterMatrixClient {
  constructor(
    private readonly homeserverUrl: string,
    private readonly appserviceToken: string,
    private readonly userId: MatrixUserId,
  ) {}

  /** Makes sure the adapter's user exists and shows as "Respond.io" in Element. */
  async register(displayName: string): Promise<void> {
    const localpart = this.userId.slice(1, this.userId.indexOf(":"));
    const response = await this.request("POST", "/_matrix/client/v3/register", {
      body: { type: "m.login.application_service", username: localpart, inhibit_login: true },
      asUser: false,
    });
    // The homeserver may already have it (M_USER_IN_USE), or create it with the registration as its sender.
    if (!response.ok) console.log(`register ${this.userId}: ${response.status} ${(await response.text()).slice(0, 200)}`);
    await this.json("PUT", `/_matrix/client/v3/profile/${encodeURIComponent(this.userId)}/displayname`, {
      displayname: displayName,
    });
  }

  async joinedRooms(): Promise<MatrixRoomId[]> {
    return z.object({ joined_rooms: z.array(z.string()) }).parse(await this.json("GET", "/_matrix/client/v3/joined_rooms"))
      .joined_rooms as MatrixRoomId[];
  }

  async roomState(room: MatrixRoomId): Promise<RoomStateEvent[]> {
    return stateSchema.parse(await this.json("GET", `/_matrix/client/v3/rooms/${encodeURIComponent(room)}/state`));
  }

  async send(room: MatrixRoomId, type: string, content: MatrixMessageContent): Promise<MatrixEventId> {
    const path = `/_matrix/client/v3/rooms/${encodeURIComponent(room)}/send/${type}/${randomUUID()}`;
    return z.object({ event_id: z.string() }).parse(await this.json("PUT", path, content)).event_id as MatrixEventId;
  }

  async upload(file: Uint8Array, mimeType: string, fileName: string): Promise<MatrixContentUri> {
    const response = await this.request("POST", "/_matrix/media/v3/upload", {
      body: file,
      contentType: mimeType,
      query: { filename: fileName },
    });
    if (!response.ok) throw new Error(`upload failed: ${response.status} ${await response.text()}`);
    return z.object({ content_uri: z.string() }).parse(await response.json()).content_uri as MatrixContentUri;
  }

  /** The file behind an `mxc://` URI (authenticated media, as the adapter's user). */
  async download(uri: MatrixContentUri): Promise<Response> {
    const [server, mediaId] = uri.replace(/^mxc:\/\//, "").split("/");
    if (!server || !mediaId) throw new Error(`not a content URI: ${uri}`);
    return this.request("GET", `/_matrix/client/v1/media/download/${encodeURIComponent(server)}/${encodeURIComponent(mediaId)}`, {
      timeoutMs: 120_000,
    });
  }

  private async json(method: "GET" | "PUT" | "POST", path: string, body?: object): Promise<object> {
    const response = await this.request(method, path, body ? { body } : {});
    if (!response.ok) throw new Error(`${method} ${path} failed: ${response.status} ${await response.text()}`);
    return (await response.json()) as object;
  }

  private request(
    method: "GET" | "PUT" | "POST",
    path: string,
    options: { body?: object | Uint8Array; contentType?: string; query?: Record<string, string>; asUser?: boolean; timeoutMs?: number },
  ): Promise<Response> {
    const url = new URL(`${this.homeserverUrl}${path}`);
    if (options.asUser !== false) url.searchParams.set("user_id", this.userId);
    for (const [key, value] of Object.entries(options.query ?? {})) url.searchParams.set(key, value);
    const binary = options.body instanceof Uint8Array;
    return fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${this.appserviceToken}`,
        ...(options.body ? { "Content-Type": options.contentType ?? "application/json" } : {}),
      },
      ...(options.body ? { body: binary ? (options.body as Uint8Array<ArrayBuffer>) : JSON.stringify(options.body) } : {}),
      signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
    });
  }
}

const stateSchema = z.array(
  z.object({
    type: z.string(),
    state_key: z.string().optional(),
    content: z
      .object({
        membership: z.string().optional(),
        displayname: z.string().nullable().optional(),
        "com.beeper.room_type": z.string().optional(),
        channel: z.object({ id: z.string().optional() }).loose().optional(),
      })
      .loose(),
  }),
);

import { randomUUID } from "node:crypto";

import { z } from "zod";

import type { RoomStateEvent } from "./bridged-room-kind.js";
import type { MatrixRoomId, MatrixUserId } from "./matrix-ids.js";
import type { RoomMember } from "./staff-membership.js";

/**
 * Client-server API calls made with the appservice token. `asUser` acts as a
 * user inside the appservice namespace (an account owner); without it the
 * call is made as the relay bot itself.
 */
export class MatrixAppserviceClient {
  constructor(
    private readonly homeserverUrl: string,
    private readonly appserviceToken: string,
    private readonly relayBotId: MatrixUserId,
  ) {}

  /** Creates an appservice-namespace user (an account owner); already existing is fine. */
  async ensureUser(userId: MatrixUserId): Promise<void> {
    const localpart = userId.slice(1, userId.indexOf(":"));
    try {
      await this.call("POST", "/register", {
        body: { type: "m.login.application_service", username: localpart, inhibit_login: true },
      });
    } catch (error) {
      if (!(error instanceof Error && error.message.includes("M_USER_IN_USE"))) throw error;
    }
  }

  /** Joins as `asUser`, or as the relay bot itself when omitted. */
  async join(room: MatrixRoomId, asUser?: MatrixUserId): Promise<void> {
    await this.call("POST", `/join/${encodeURIComponent(room)}`, { asUser, body: {} });
  }

  async invite(room: MatrixRoomId, userId: MatrixUserId, asUser: MatrixUserId): Promise<void> {
    await this.call("POST", `/rooms/${encodeURIComponent(room)}/invite`, {
      asUser,
      body: { user_id: userId },
    });
  }

  async sendText(room: MatrixRoomId, text: string, asUser?: MatrixUserId): Promise<void> {
    await this.call(
      "PUT",
      `/rooms/${encodeURIComponent(room)}/send/m.room.message/${randomUUID()}`,
      { asUser, body: { msgtype: "m.text", body: text } },
    );
  }

  async leave(room: MatrixRoomId, asUser: MatrixUserId, reason?: string): Promise<void> {
    await this.call("POST", `/rooms/${encodeURIComponent(room)}/leave`, { asUser, body: reason ? { reason } : {} });
  }

  async kick(room: MatrixRoomId, userId: MatrixUserId, asUser: MatrixUserId): Promise<void> {
    await this.call("POST", `/rooms/${encodeURIComponent(room)}/kick`, { asUser, body: { user_id: userId } });
  }

  async setDisplayName(asUser: MatrixUserId, name: string): Promise<void> {
    await this.call("PUT", `/profile/${encodeURIComponent(asUser)}/displayname`, { asUser, body: { displayname: name } });
  }

  /** The user's global display name, or undefined when none is set. */
  async displayName(userId: MatrixUserId): Promise<string | undefined> {
    const value = await this.call("GET", `/profile/${encodeURIComponent(userId)}/displayname`, { allowNotFound: true });
    return value === notFound ? undefined : z.object({ displayname: z.string().optional() }).parse(value).displayname;
  }

  /** A public read receipt (`m.read`) on `eventId`, which the bridges carry to WhatsApp and Telegram. */
  async sendReadReceipt(room: MatrixRoomId, eventId: string, asUser: MatrixUserId): Promise<void> {
    const path = `/rooms/${encodeURIComponent(room)}/receipt/m.read/${encodeURIComponent(eventId)}`;
    await this.call("POST", path, { asUser, body: {} });
  }

  async setTyping(room: MatrixRoomId, asUser: MatrixUserId, typing: boolean, timeoutMs: number): Promise<void> {
    const path = `/rooms/${encodeURIComponent(room)}/typing/${encodeURIComponent(asUser)}`;
    await this.call("PUT", path, { asUser, body: typing ? { typing, timeout: timeoutMs } : { typing } });
  }

  /** Sends any room event and returns its ID. */
  async sendEvent(room: MatrixRoomId, type: string, content: JsonObject, asUser: MatrixUserId): Promise<string> {
    const response = await this.call("PUT", `/rooms/${encodeURIComponent(room)}/send/${type}/${randomUUID()}`, { asUser, body: content });
    return eventIdSchema.parse(response).event_id;
  }

  async redact(room: MatrixRoomId, eventId: string, asUser: MatrixUserId): Promise<void> {
    const path = `/rooms/${encodeURIComponent(room)}/redact/${encodeURIComponent(eventId)}/${randomUUID()}`;
    await this.call("PUT", path, { asUser, body: {} });
  }

  /** The room's latest events of any type, newest first, with their content as sent. */
  async recentEvents(room: MatrixRoomId, asUser: MatrixUserId, limit: number): Promise<RoomEvent[]> {
    const response = rawEventsSchema.parse(
      await this.call("GET", `/rooms/${encodeURIComponent(room)}/messages`, { asUser, query: { dir: "b", limit: String(limit) } }),
    );
    return response.chunk as RoomEvent[];
  }

  async joinedRooms(asUser: MatrixUserId): Promise<MatrixRoomId[]> {
    const response = await this.call("GET", "/joined_rooms", { asUser });
    return joinedRoomsSchema.parse(response).joined_rooms as MatrixRoomId[];
  }

  /** Rooms the user is invited to, with the user who sent each invite. */
  async pendingInvites(asUser: MatrixUserId): Promise<Map<MatrixRoomId, MatrixUserId>> {
    const filter = JSON.stringify({
      presence: { types: [] },
      account_data: { types: [] },
      room: { timeline: { limit: 0 }, state: { types: [] }, ephemeral: { types: [] } },
    });
    const response = syncInvitesSchema.parse(
      await this.call("GET", "/sync", { asUser, query: { timeout: "0", filter } }),
    );
    const invites = new Map<MatrixRoomId, MatrixUserId>();
    for (const [room, invite] of Object.entries(response.rooms?.invite ?? {})) {
      const memberEvent = invite.invite_state.events.find(
        event => event.type === "m.room.member" && event.state_key === asUser,
      );
      if (memberEvent) invites.set(room as MatrixRoomId, memberEvent.sender as MatrixUserId);
    }
    return invites;
  }

  /**
   * The network chat a bridged room stands for, as the bridge records it in
   * `m.bridge` (`channel.id`): "120363…@g.us" for a WhatsApp group,
   * "…@newsletter" for a channel. Undefined for any other room.
   */
  async bridgedChatId(room: MatrixRoomId, asUser: MatrixUserId): Promise<string | undefined> {
    return (await this.roomState(room, asUser)).find(event => event.type === "m.bridge")?.content.channel?.id;
  }

  async roomState(room: MatrixRoomId, asUser: MatrixUserId): Promise<RoomStateEvent[]> {
    return stateSchema.parse(
      await this.call("GET", `/rooms/${encodeURIComponent(room)}/state`, { asUser }),
    );
  }

  async setRoomName(room: MatrixRoomId, name: string, asUser: MatrixUserId): Promise<void> {
    await this.call("PUT", `/rooms/${encodeURIComponent(room)}/state/m.room.name/`, { asUser, body: { name } });
  }

  async members(room: MatrixRoomId, asUser: MatrixUserId): Promise<RoomMember[]> {
    const response = membersSchema.parse(
      await this.call("GET", `/rooms/${encodeURIComponent(room)}/members`, { asUser }),
    );
    return response.chunk.map(event => ({
      userId: event.state_key as MatrixUserId,
      membership: event.content.membership,
    }));
  }

  /** The room's latest text messages, newest first. */
  async recentMessages(room: MatrixRoomId, asUser: MatrixUserId, limit: number): Promise<RoomTextMessage[]> {
    const response = messagesSchema.parse(
      await this.call("GET", `/rooms/${encodeURIComponent(room)}/messages`, {
        asUser,
        query: { dir: "b", limit: String(limit) },
      }),
    );
    return response.chunk.flatMap(event =>
      event.type === "m.room.message" && typeof event.content.body === "string"
        ? [{ sender: event.sender as MatrixUserId, sentAt: new Date(event.origin_server_ts), body: event.content.body }]
        : [],
    );
  }

  /** Per-room account data of `asUser`, or undefined when never written. */
  async roomAccountData(room: MatrixRoomId, type: string, asUser: MatrixUserId): Promise<JsonValue | undefined> {
    const path = `/user/${encodeURIComponent(asUser)}/rooms/${encodeURIComponent(room)}/account_data/${type}`;
    const value = await this.call("GET", path, { asUser, allowNotFound: true });
    return value === notFound ? undefined : value;
  }

  async setRoomAccountData(room: MatrixRoomId, type: string, asUser: MatrixUserId, content: JsonObject): Promise<void> {
    const path = `/user/${encodeURIComponent(asUser)}/rooms/${encodeURIComponent(room)}/account_data/${type}`;
    await this.call("PUT", path, { asUser, body: content });
  }

  /** Global account data of `asUser` (an account owner), or undefined when never written. */
  async userAccountData(asUser: MatrixUserId, type: string): Promise<JsonValue | undefined> {
    const value = await this.call("GET", `/user/${encodeURIComponent(asUser)}/account_data/${type}`, { asUser, allowNotFound: true });
    return value === notFound ? undefined : value;
  }

  async setUserAccountData(asUser: MatrixUserId, type: string, content: JsonObject): Promise<void> {
    await this.call("PUT", `/user/${encodeURIComponent(asUser)}/account_data/${type}`, { asUser, body: content });
  }

  /** The relay bot's own global account data, or undefined when never written. */
  async ownAccountData(type: string): Promise<JsonValue | undefined> {
    const path = `/user/${encodeURIComponent(this.relayBotId)}/account_data/${type}`;
    const value = await this.call("GET", path, { allowNotFound: true });
    return value === notFound ? undefined : value;
  }

  async setOwnAccountData(type: string, content: JsonObject): Promise<void> {
    const path = `/user/${encodeURIComponent(this.relayBotId)}/account_data/${type}`;
    await this.call("PUT", path, { body: content });
  }

  async resolveAlias(alias: string): Promise<MatrixRoomId> {
    const response = await this.call("GET", `/directory/room/${encodeURIComponent(alias)}`, {});
    return roomIdSchema.parse(response).room_id as MatrixRoomId;
  }

  /** A private room created by `asUser` (an account owner), with the given people invited. */
  async createRoomAs(
    asUser: MatrixUserId,
    room: { name: string; topic: string; invite: MatrixUserId[] },
  ): Promise<MatrixRoomId> {
    const response = await this.call("POST", "/createRoom", {
      asUser,
      body: { preset: "private_chat", name: room.name, topic: room.topic, invite: room.invite },
    });
    return roomIdSchema.parse(response).room_id as MatrixRoomId;
  }

  /** A state event's content, or undefined when the room has none. */
  async stateEvent(room: MatrixRoomId, type: string, stateKey: string, asUser: MatrixUserId): Promise<JsonValue | undefined> {
    const path = `/rooms/${encodeURIComponent(room)}/state/${type}/${encodeURIComponent(stateKey)}`;
    const value = await this.call("GET", path, { asUser, allowNotFound: true });
    return value === notFound ? undefined : value;
  }

  async sendState(room: MatrixRoomId, type: string, stateKey: string, content: JsonObject, asUser: MatrixUserId): Promise<void> {
    await this.call("PUT", `/rooms/${encodeURIComponent(room)}/state/${type}/${encodeURIComponent(stateKey)}`, {
      asUser,
      body: content,
    });
  }

  /** Sets these people's power levels and keeps the rest of the room's power levels as they are. */
  async setUserPowerLevels(room: MatrixRoomId, levels: Record<MatrixUserId, number>, asUser: MatrixUserId): Promise<void> {
    const path = `/rooms/${encodeURIComponent(room)}/state/m.room.power_levels/`;
    const current = await this.call("GET", path, { asUser });
    const { users } = powerLevelUsersSchema.parse(current);
    await this.call("PUT", path, { asUser, body: { ...(current as JsonObject), users: { ...users, ...levels } } });
  }

  /** A bot-style message: clients show it greyed and bridges never relay it. */
  /** Returns the notice's event ID. */
  async sendNotice(room: MatrixRoomId, text: string, asUser: MatrixUserId): Promise<string> {
    const response = await this.call("PUT", `/rooms/${encodeURIComponent(room)}/send/m.room.message/${randomUUID()}`, {
      asUser,
      body: { msgtype: "m.notice", body: text },
    });
    return eventIdSchema.parse(response).event_id;
  }

  /**
   * A new room only the relay bot is in. No alias: tuwunel lets an appservice
   * create aliases only in its own alias namespace, and the relay bot has none.
   */
  async createPrivateRoom(name: string): Promise<MatrixRoomId> {
    const response = await this.call("POST", "/createRoom", { body: { preset: "private_chat", name } });
    return roomIdSchema.parse(response).room_id as MatrixRoomId;
  }

  /** Keeps a file in the homeserver's media repository (a Telegram number's profile photo, to put back later). */
  async uploadMedia(bytes: Uint8Array, contentType: string, fileName: string): Promise<string> {
    const url = new URL(`${this.homeserverUrl}/_matrix/media/v3/upload`);
    url.searchParams.set("filename", fileName);
    const response = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.appserviceToken}`, "Content-Type": contentType },
      body: new Uint8Array(bytes),
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) throw new Error(`media upload failed: ${response.status} ${await response.text()}`);
    return z.object({ content_uri: z.string().startsWith("mxc://") }).parse(await response.json()).content_uri;
  }

  async downloadMedia(mxc: string): Promise<Uint8Array> {
    const [server, mediaId] = mxc.slice("mxc://".length).split("/");
    const url = `${this.homeserverUrl}/_matrix/client/v1/media/download/${encodeURIComponent(server ?? "")}/${encodeURIComponent(mediaId ?? "")}`;
    const response = await fetch(url, { headers: { Authorization: `Bearer ${this.appserviceToken}` }, signal: AbortSignal.timeout(60_000) });
    if (!response.ok) throw new Error(`media download of ${mxc} failed: ${response.status}`);
    return new Uint8Array(await response.arrayBuffer());
  }

  private async call(
    method: "GET" | "POST" | "PUT",
    path: string,
    options: {
      asUser?: MatrixUserId | undefined;
      body?: JsonObject;
      query?: Record<string, string>;
      allowNotFound?: boolean;
    },
  ): Promise<JsonValue | typeof notFound> {
    const url = new URL(`${this.homeserverUrl}/_matrix/client/v3${path}`);
    if (options.asUser) url.searchParams.set("user_id", options.asUser);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      url.searchParams.set(key, value);
    }
    const response = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${this.appserviceToken}`,
        ...(options.body ? { "Content-Type": "application/json" } : {}),
      },
      ...(options.body ? { body: JSON.stringify(options.body) } : {}),
      signal: AbortSignal.timeout(30_000),
    });
    if (options.allowNotFound && response.status === 404) return notFound;
    if (!response.ok) {
      throw new Error(`${method} ${path} failed: ${response.status} ${await response.text()}`);
    }
    return (await response.json()) as JsonValue;
  }
}

export interface RoomEvent {
  event_id: string;
  type: string;
  sender: MatrixUserId;
  content: JsonObject;
}

export interface RoomTextMessage {
  sender: MatrixUserId;
  sentAt: Date;
  body: string;
}

export type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject;
export interface JsonObject {
  [key: string]: JsonValue;
}

const notFound = Symbol("not found");

const rawEventsSchema = z.object({
  chunk: z.array(z.object({ event_id: z.string(), type: z.string(), sender: z.string(), content: z.record(z.string(), z.unknown()) })),
});
const joinedRoomsSchema = z.object({ joined_rooms: z.array(z.string()) });
const roomIdSchema = z.object({ room_id: z.string() });
const eventIdSchema = z.object({ event_id: z.string() });
const stateSchema = z.array(
  z.object({
    type: z.string(),
    sender: z.string().optional(),
    state_key: z.string().optional(),
    origin_server_ts: z.number().optional(),
    content: z.object({
      type: z.string().optional(),
      users: z.record(z.string(), z.number()).optional(),
      users_default: z.number().optional(),
      events: z.record(z.string(), z.number()).optional(),
      events_default: z.number().optional(),
      invite: z.number().optional(),
      kick: z.number().optional(),
      redact: z.number().optional(),
      state_default: z.number().optional(),
      name: z.string().optional(),
      membership: z.string().optional(),
      "com.beeper.room_type": z.string().optional(),
    }).loose(),
  }),
);
const powerLevelUsersSchema = z.object({ users: z.record(z.string(), z.number()).optional() });
const messagesSchema = z.object({
  chunk: z.array(
    z.object({
      type: z.string(),
      sender: z.string(),
      origin_server_ts: z.number(),
      content: z.object({ body: z.string().optional() }).loose(),
    }),
  ),
});
const membersSchema = z.object({
  chunk: z.array(
    z.object({
      state_key: z.string(),
      content: z.object({ membership: z.enum(["join", "invite", "leave", "ban", "knock"]) }),
    }),
  ),
});
const syncInvitesSchema = z.object({
  rooms: z
    .object({
      invite: z
        .record(
          z.string(),
          z.object({
            invite_state: z.object({
              events: z.array(
                z.object({ type: z.string(), state_key: z.string().optional(), sender: z.string() }),
              ),
            }),
          }),
        )
        .optional(),
    })
    .optional(),
});

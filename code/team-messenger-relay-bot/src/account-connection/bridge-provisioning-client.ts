import { z } from "zod";

import type { WhatsAppFirstChats } from "../whatsapp-first-chats.js";
import type { JsonObject, JsonValue } from "../matrix-client.js";
import type { MatrixRoomId, MatrixUserId } from "../matrix-ids.js";

export type BridgeLoginFlow = "qr" | "phone";

export interface BridgeLogin {
  id: string;
  name: string;
  /** The account's space in Element, which the bridge names "WhatsApp (+7…)" / "Telegram (nick)". */
  spaceRoom?: MatrixRoomId | undefined;
  /**
   * The messenger ended the session (WhatsApp unlinked the device, the phone was offline too long).
   * The bridge keeps such a login, so its id still names the account.
   */
  loggedOut: boolean;
  /** The bridge's state for the login, such as CONNECTED, TRANSIENT_DISCONNECT or BAD_CREDENTIALS. */
  state?: string | undefined;
  /** Why, as the bridge's error code, such as wa-logged-out or wa-temporary-ban. */
  error?: string | undefined;
  /** Until when WhatsApp restricts the number (no new chats, linked devices may stop), while it does. */
  restrictedUntil?: Date | undefined;
  enforcementType?: string | undefined;
  onConnect?: boolean | undefined;
}

/**
 * The mautrix bridge provisioning API (`/_matrix/provision/v3`), used to log an
 * account in on behalf of its owner. Login is a chain of steps:
 *
 *   start(qr)    ──> display_and_wait: QR (refreshed) ──> [user_input: 2FA password] ──> complete
 *   start(phone) ──> user_input: phone ──> display_and_wait: pairing code (WhatsApp)
 *                                      └─> user_input: code from Telegram ─────────────> complete
 */
export class BridgeProvisioningClient {
  constructor(
    private readonly provisioningUrl: string,
    private readonly sharedSecret: string,
    private readonly firstChats?: WhatsAppFirstChats,
  ) {}

  async logins(owner: MatrixUserId): Promise<BridgeLogin[]> {
    const response = whoamiSchema.parse(await this.call("GET", "/whoami", owner));
    return (response.logins ?? []).map(login => ({
      id: login.id,
      name: login.name || login.id,
      spaceRoom: login.space_room as MatrixRoomId | undefined,
      loggedOut: login.state?.state_event === "BAD_CREDENTIALS",
      state: login.state?.state_event,
      error: login.state?.error,
      restrictedUntil: login.state?.info?.reachout_timelock_until,
      ...(login.state?.info?.enforcement_type && { enforcementType: login.state.info.enforcement_type }),
      ...(login.state?.info?.on_connect !== undefined && { onConnect: login.state.info.on_connect }),
    }));
  }

  async startLogin(owner: MatrixUserId, flow: BridgeLoginFlow): Promise<BridgeLoginStep> {
    return loginStepSchema.parse(await this.call("POST", `/login/start/${flow}`, owner));
  }

  /** Waits on a displayed QR or code, or submits typed input such as a phone number or password. */
  async continueLogin(
    owner: MatrixUserId,
    step: BridgeLoginStep,
    input?: Record<string, string>,
  ): Promise<BridgeLoginStep> {
    const path = `/login/step/${step.login_id}/${encodeURIComponent(step.step_id)}/${step.type}`;
    const body = step.type === "user_input" ? (input ?? {}) : undefined;
    return loginStepSchema.parse(await this.call("POST", path, owner, body));
  }

  async cancelLogin(owner: MatrixUserId, step: BridgeLoginStep): Promise<void> {
    await this.call("POST", `/login/cancel/${step.login_id}`, owner);
  }

  async logoutAll(owner: MatrixUserId): Promise<void> {
    await this.call("POST", "/logout/all", owner);
  }

  async logout(owner: MatrixUserId, loginId: string): Promise<void> {
    await this.call("POST", `/logout/${encodeURIComponent(loginId)}`, owner);
  }

  /**
   * Finds a person on the network by phone number (or Telegram username) as the
   * owner's account, and with `openChat` creates or finds the private chat with
   * them. Undefined when the network has no such person. `loginId` picks one of
   * the owner's logins; without it the bridge takes the lowest id, logged out or not.
   */
  async resolvePerson(
    owner: MatrixUserId,
    identifier: string,
    openChat: boolean,
    loginId?: string,
  ): Promise<ResolvedPerson | undefined> {
    const resolve = () => this.resolve(owner, identifier, openChat, loginId);
    if (!openChat || !this.firstChats) return resolve();
    const login = (await this.logins(owner)).find(entry => entry.id === loginId);
    if (!login) throw new BridgeLoginError("WhatsApp login unavailable");
    return this.firstChats.open(login, identifier, resolve);
  }

  private async resolve(owner: MatrixUserId, identifier: string, openChat: boolean, loginId?: string): Promise<ResolvedPerson | undefined> {
    const path = `/${openChat ? "create_dm" : "resolve_identifier"}/${encodeURIComponent(identifier)}`;
    try {
      return resolvedPersonSchema.parse(await this.call(openChat ? "POST" : "GET", path, owner, undefined, loginId));
    } catch (error) {
      if (error instanceof BridgeLoginError && error.notFound) return undefined;
      throw error;
    }
  }

  /** Contacts of one login whose name or number contains `query` (the bridge's contact search). */
  async searchPeople(owner: MatrixUserId, query: string, loginId: string): Promise<ResolvedPerson[]> {
    const response = searchResultsSchema.parse(await this.call("POST", "/search_users", owner, { query }, loginId));
    return response.results ?? [];
  }

  /** Creates a group on the network as the owner's account; participants are network ids or ghost Matrix ids. */
  async createGroup(
    owner: MatrixUserId,
    group: { name: string; participants: string[] },
    loginId?: string,
  ): Promise<CreatedGroup> {
    const body = { name: { name: group.name }, participants: group.participants };
    return createdGroupSchema.parse(await this.call("POST", "/create_group/group", owner, body, loginId));
  }

  /** Creates a WhatsApp channel owned by the owner's account (our bridge build's `channel` group type). */
  async createChannel(owner: MatrixUserId, name: string, loginId?: string): Promise<CreatedGroup> {
    return createdGroupSchema.parse(await this.call("POST", "/create_group/channel", owner, { name: { name } }, loginId));
  }

  /**
   * Makes a WhatsApp group member an admin, or dismisses them, as one of the
   * owner's logins (our bridge build's `cirqle/group_admin`); `participant` is
   * their ghost or the owner of another of our numbers. The bridge answers once
   * WhatsApp accepted, and refuses with 400, 403, 502 or 504 and a message for people.
   */
  async setGroupAdmin(
    owner: MatrixUserId,
    loginId: string,
    change: { room: MatrixRoomId; participant: MatrixUserId; admin: boolean },
  ): Promise<void> {
    const body = { room_id: change.room, participant: change.participant, admin: change.admin };
    await this.call("POST", "/cirqle/group_admin", owner, body, loginId);
  }

  /**
   * The invite link of a WhatsApp group or community, as one of the owner's
   * logins (our bridge build's `cirqle/invite_link`); `reset` revokes the old
   * link first. The bridge refuses with 400, 403, 502 or 504 and a message for people.
   */
  async inviteLink(owner: MatrixUserId, loginId: string, request: { room: MatrixRoomId; reset: boolean }): Promise<string> {
    const body = { room_id: request.room, reset: request.reset };
    return inviteLinkSchema.parse(await this.call("POST", "/cirqle/invite_link", owner, body, loginId)).link;
  }

  async shareGroupHistory(
    owner: MatrixUserId,
    loginId: string,
    request: { room: MatrixRoomId; participant: MatrixUserId; joinedAt: number },
  ): Promise<void> {
    const body = { room_id: request.room, participant: request.participant, joined_at: request.joinedAt };
    historyShareSchema.parse(await this.call("POST", "/cirqle/share_group_history", owner, body, loginId));
  }

  private async call(
    method: "GET" | "POST",
    path: string,
    owner: MatrixUserId,
    body?: JsonObject,
    loginId?: string,
  ): Promise<JsonValue> {
    const url = new URL(`${this.provisioningUrl}/_matrix/provision/v3${path}`);
    url.searchParams.set("user_id", owner);
    if (loginId) url.searchParams.set("login_id", loginId);
    const response = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${this.sharedSecret}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(5 * 60_000),
    });
    if (!response.ok) {
      const error = bridgeErrorSchema.safeParse(await response.json().catch(() => undefined));
      // mautrix also returns M_NOT_FOUND for a stale login_id. That says
      // nothing about the recipient and must not release a chat reservation.
      const notFound = response.status === 404 && error.success &&
        error.data.errcode === "M_NOT_FOUND" && error.data.error !== "Login not found";
      throw new BridgeLoginError(error.success ? error.data.error : `bridge returned ${response.status}`, notFound, response.status);
    }
    return (await response.json()) as JsonValue;
  }
}

/** The bridge refused a request; its message is meant for people. */
export class BridgeLoginError extends Error {
  constructor(
    message: string,
    readonly notFound = false,
    /** The bridge's HTTP status. */
    readonly status = 400,
  ) {
    super(message);
  }
}

const resolvedPersonSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  mxid: z.string().optional(),
  dm_room_mxid: z.string().optional(),
  /** Such as `tel:+14695551234`. */
  identifiers: z.array(z.string()).nullish(),
});

export type ResolvedPerson = z.infer<typeof resolvedPersonSchema>;

const searchResultsSchema = z.object({ results: z.array(resolvedPersonSchema).nullish() });

const createdGroupSchema = z.object({
  id: z.string(),
  mxid: z.string(),
  failed_participants: z.record(z.string(), z.object({ reason: z.string().optional() }).loose()).optional(),
});

export type CreatedGroup = z.infer<typeof createdGroupSchema>;

const loginStepSchema = z.object({
  login_id: z.string(),
  type: z.enum(["display_and_wait", "user_input", "complete", "cookies", "webauthn", "client_http"]),
  step_id: z.string(),
  instructions: z.string().optional(),
  display_and_wait: z.object({ type: z.string(), data: z.string().optional() }).optional(),
  user_input: z
    .object({
      fields: z.array(
        z.object({
          type: z.string(),
          id: z.string(),
          name: z.string(),
          description: z.string().optional(),
        }),
      ),
    })
    .optional(),
});

export type BridgeLoginStep = z.infer<typeof loginStepSchema>;

const whoamiSchema = z.object({
  logins: z
    .array(
      z.object({
        id: z.string(),
        name: z.string().optional(),
        space_room: z.string().optional(),
        state: z
          .object({
            state_event: z.string(),
            error: z.string().optional(),
            info: z.object({
              reachout_timelock_until: z.coerce.date().optional(),
              enforcement_type: z.string().optional(),
              on_connect: z.boolean().optional(),
            }).nullish(),
          })
          .optional(),
      }),
    )
    .nullish(),
});

const bridgeErrorSchema = z.object({ error: z.string(), errcode: z.string().optional() });
const inviteLinkSchema = z.object({ link: z.string().startsWith("https://chat.whatsapp.com/") });
const historyShareSchema = z.object({ sent: z.literal(true) });

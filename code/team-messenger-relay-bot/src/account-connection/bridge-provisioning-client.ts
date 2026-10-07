import { z } from "zod";

import type { JsonValue } from "../matrix-client.js";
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
  ) {}

  async logins(owner: MatrixUserId): Promise<BridgeLogin[]> {
    const response = whoamiSchema.parse(await this.call("GET", "/whoami", owner));
    return (response.logins ?? []).map(login => ({
      id: login.id,
      name: login.name || login.id,
      spaceRoom: login.space_room as MatrixRoomId | undefined,
      loggedOut: login.state?.state_event === "BAD_CREDENTIALS",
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

  private async call(
    method: "GET" | "POST",
    path: string,
    owner: MatrixUserId,
    body?: Record<string, string>,
  ): Promise<JsonValue> {
    const url = new URL(`${this.provisioningUrl}/_matrix/provision/v3${path}`);
    url.searchParams.set("user_id", owner);
    const response = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${this.sharedSecret}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(5 * 60_000),
    });
    const json = (await response.json()) as JsonValue;
    if (!response.ok) {
      const error = bridgeErrorSchema.safeParse(json);
      throw new BridgeLoginError(error.success ? error.data.error : `bridge returned ${response.status}`);
    }
    return json;
  }
}

export class BridgeLoginError extends Error {}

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
        state: z.object({ state_event: z.string() }).optional(),
      }),
    )
    .nullish(),
});

const bridgeErrorSchema = z.object({ error: z.string() });

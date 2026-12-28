import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import QRCode from "qrcode";
import { z } from "zod";

import { anotherNumberMessage, heldByAnotherNumber, primaryLogin } from "../account-logins.js";
import type { ConnectedAccountRegistry } from "../connected-account-registry.js";
import type { InboxDeletion } from "../inbox-deletion.js";
import type { InboxReaderRegistry } from "../inbox-readers.js";
import type { RespondIoInboxRegistry } from "../respond-io-inboxes.js";
import { TelegramDefaultsRollout } from "../telegram-numbers/telegram-defaults-rollout.js";
import type { TelegramNumberPool } from "../telegram-numbers/telegram-number-pool.js";
import { staffUserId, type TeamStaffRegistry } from "../team-staff-registry.js";
import { readWhatsAppLidPhones } from "../whatsapp-lid-phones.js";
import { createRelinkToken, readRelinkToken, type WhatsAppRelink } from "../whatsapp-relink.js";
import {
  accountNamePattern,
  accountOwnerId,
  type BridgeName,
  type MatrixUserId,
} from "../matrix-ids.js";
import {
  BridgeLoginError,
  type BridgeLogin,
  type BridgeLoginStep,
  type BridgeProvisioningClient,
} from "./bridge-provisioning-client.js";
import { createConnectionToken, readConnectionToken } from "./connection-link.js";
import { invalidLinkHtml, connectionPageHtml } from "./connection-page.js";
import { connectionViewFor, type ConnectionView } from "./connection-view.js";
import { bearerMatches, readBody, send, sendJson } from "./http-exchange.js";
import type { NewRespondIoChat } from "../respond-io-chats.js";
import { handleInboxReaderApi } from "./inbox-reader-routes.js";
import { handleTeacherSignIn, handleTelegramNumberApi } from "./telegram-number-routes.js";

export interface ConnectionServerOptions {
  host: string;
  port: number;
  serverName: string;
  publicUrl: string;
  connectionSecret: string;
  /** Bearer token Directory uses for `/api`. */
  adminApiToken: string;
  provisioning: Record<BridgeName, BridgeProvisioningClient>;
  registry: ConnectedAccountRegistry;
  staff: TeamStaffRegistry;
  /** Called after Directory grants or revokes someone, so their chats change right away. */
  onStaffChanged: (userId: MatrixUserId, granted: boolean) => void;
  readers: InboxReaderRegistry;
  respondIo: RespondIoInboxRegistry;
  /** Called after Directory changes who reads an inbox. */
  onReadersChanged: () => void;
  /** Called when the bridge logs an account in through the page. */
  onConnected: (owner: MatrixUserId) => void;
  relink: WhatsAppRelink;
  telegramNumbers: TelegramNumberPool;
  /** Directory's Delete of an inbox that is not connected (inbox-deletion.ts). */
  deletion: InboxDeletion;
  /** The WhatsApp bridge database (read-only); `/api/whatsapp/lid-phones` is off without it. */
  whatsappBridgeDatabase: string | null;
  /** Learning Center's token for `/api/whatsapp/lid-phones`, which the admin token does not open. */
  lidPhonesApiToken: string | null;
  /** The Respond.io adapter's token for `/api/respond-io/chats`, which the admin token does not open. */
  respondIoApiToken: string | null;
  /** Opens a private chat for a manager's first message from Respond.io (respond-io-chats.ts). */
  openRespondIoChat: (phone: string) => Promise<NewRespondIoChat>;
  /** Element's people search and createRoom, which nginx sends here (element-chats/client-api-proxy.ts). */
  clientApi: (request: IncomingMessage, response: ServerResponse) => Promise<void>;
  /** The shared contact book's first fill from every number's private chats (contact-book-seed.ts). */
  fillContactBook: (apply: boolean) => Promise<object>;
}

/**
 * Two surfaces on one port:
 *
 *   /connect/<token>   public page: scan a QR or enter a pairing code; the
 *                      bridge logs the account in under its owner
 *   /api/accounts...   Directory (bearer token): issue links, read status, disconnect, delete
 *   /api/staff...      Directory (bearer token): who may sign in to the messenger
 *   /api/inboxes...    Directory (bearer token): who reads which account, and which go to Respond.io (inbox-reader-routes.ts)
 *   /relink/<token>    the WhatsApp phone's macro: the pairing code to type in, or nothing;
 *                      POST …/unbanned: WhatsApp lifted the number's ban
 *   /teacher/<token>   public page: a teacher signs in to the Telegram number issued to them
 *   /api/telegram/...  Directory (bearer token): the teacher number pool (telegram-number-routes.ts)
 *   /api/contacts/fill-from-chats  the admin token, by hand at rollout: the shared contact book's first fill
 *   /api/respond-io/chats  the Respond.io adapter (its own token): opens a private chat for a manager's first message
 *   /_matrix/client/... Element's people search and createRoom, from nginx on the Matrix host only
 *
 * Relay and staff access are set up afterwards by the relay bot when the bridge
 * opens the account's chats.
 */
export function startConnectionServer(options: ConnectionServerOptions): Server {
  /** Each login in progress, with the logins the account had when it started. */
  const pendingLogins = new Map<MatrixUserId, { step: BridgeLoginStep; before: BridgeLogin[] }>();
  const telegramNumberRoutes = {
    pool: options.telegramNumbers,
    rollout: new TelegramDefaultsRollout(options.telegramNumbers),
    publicUrl: options.publicUrl,
    connectionSecret: options.connectionSecret,
  };
  const inboxReaderRoutes = {
    serverName: options.serverName,
    registry: options.registry,
    readers: options.readers,
    respondIo: options.respondIo,
    onReadersChanged: options.onReadersChanged,
  };
  const ownerOf = (bridge: BridgeName, accountName: string) =>
    accountOwnerId(bridge, accountName, options.serverName);

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const path = new URL(request.url ?? "/", "http://connection").pathname;
    if (path.startsWith("/_matrix/client/")) {
      await options.clientApi(request, response);
      return;
    }
    if (path.startsWith("/api/")) {
      await handleAdminApi(request, response, path);
      return;
    }
    if (await handleRelinkPhone(request, response, path, options)) return;
    const teacherRoute = path.match(/^\/teacher\/([A-Za-z0-9_.-]+)(\/status|\/start)?$/);
    if (teacherRoute?.[1]) {
      await handleTeacherSignIn(request, response, teacherRoute[1], teacherRoute[2], telegramNumberRoutes);
      return;
    }
    const route = path.match(/^\/connect\/([A-Za-z0-9_.-]+)(\/start|\/next)?$/);
    const invite = route?.[1] ? readConnectionToken(route[1], options.connectionSecret) : undefined;
    if (!invite) {
      send(response, 404, "text/html; charset=utf-8", invalidLinkHtml);
      return;
    }
    if (request.method === "GET" && !route?.[2]) {
      send(response, 200, "text/html; charset=utf-8", connectionPageHtml(invite.bridge));
      return;
    }
    if (request.method !== "POST") {
      sendJson(response, 405, {});
      return;
    }
    const provisioning = options.provisioning[invite.bridge];
    const owner = ownerOf(invite.bridge, invite.accountName);
    const body = connectRequestSchema.parse(JSON.parse((await readBody(request)) || "{}"));
    if (invite.bridge === "whatsapp") await options.relink.beginManual(owner);
    const view = await (route?.[2] === "/start"
      ? start(provisioning, owner, body.flow)
      : next(provisioning, owner, body.fields)
    ).catch((error: Error) => {
      pendingLogins.delete(owner);
      console.error(`connecting ${owner} failed:`, error.message);
      return {
        state: "error",
        message: error instanceof BridgeLoginError ? error.message : "Что-то пошло не так. Попробуйте ещё раз.",
      } satisfies ConnectionView;
    });
    sendJson(response, 200, await toWire(view));
  }

  async function start(
    provisioning: BridgeProvisioningClient,
    owner: MatrixUserId,
    flow: "qr" | "phone",
  ): Promise<ConnectionView> {
    const before = await provisioning.logins(owner);
    const login = primaryLogin(before);
    if (login && !login.loggedOut) return { state: "connected", accountName: login.name };
    const previous = pendingLogins.get(owner);
    if (previous) await provisioning.cancelLogin(owner, previous.step).catch(() => undefined);
    return remember(provisioning, owner, before, await provisioning.startLogin(owner, flow));
  }

  async function next(
    provisioning: BridgeProvisioningClient,
    owner: MatrixUserId,
    fields?: Record<string, string>,
  ): Promise<ConnectionView> {
    const pending = pendingLogins.get(owner);
    if (!pending) return { state: "error", message: "Вход не начат. Обновите страницу." };
    // WhatsApp names a login by its number, so a different one is refused before it is linked.
    const phone = pending.step.user_input?.fields.find(field => field.type === "phone_number");
    const typed = phone && fields?.[phone.id]?.replace(/\D/g, "");
    const held = typed ? heldByAnotherNumber(pending.before, typed) : undefined;
    if (held && provisioning === options.provisioning.whatsapp) {
      pendingLogins.delete(owner);
      await provisioning.cancelLogin(owner, pending.step).catch(() => undefined);
      console.log(`${owner}: refused +${typed}, the account holds ${held.name}`);
      return { state: "error", message: anotherNumberMessage(held) };
    }
    return remember(provisioning, owner, pending.before, await provisioning.continueLogin(owner, pending.step, fields));
  }

  async function remember(
    provisioning: BridgeProvisioningClient,
    owner: MatrixUserId,
    before: BridgeLogin[],
    step: BridgeLoginStep,
    passwordFilled = false,
  ): Promise<ConnectionView> {
    // Once only: if the bridge asks again, the stored password is wrong and the person sees the field.
    const passwordField = passwordFilled ? undefined : step.user_input?.fields.find(field => field.type === "password");
    const password = passwordField && (await options.telegramNumbers.cloudPasswordFor(owner));
    if (passwordField && password) {
      const next = await provisioning.continueLogin(owner, step, { [passwordField.id]: password });
      return remember(provisioning, owner, before, next, true);
    }
    if (step.type !== "complete") {
      pendingLogins.set(owner, { step, before });
      return connectionViewFor(step);
    }
    pendingLogins.delete(owner);
    const after = await provisioning.logins(owner);
    // A QR shows the number only once it is linked: a different one is logged out again at once.
    for (const added of after.filter(login => !before.some(entry => entry.id === login.id))) {
      const held = heldByAnotherNumber(before, added.id);
      if (!held) continue;
      await provisioning.logout(owner, added.id);
      console.log(`${owner}: logged ${added.name} out again, the account holds ${held.name}`);
      return { state: "error", message: anotherNumberMessage(held) };
    }
    const login = primaryLogin(after);
    console.log(`${owner} connected as ${login?.name ?? "?"}`);
    if (provisioning === options.provisioning.whatsapp && login) await options.relink.manualConnected(owner, login);
    options.onConnected(owner);
    return { state: "connected", accountName: login?.name ?? "" };
  }

  async function handleAdminApi(request: IncomingMessage, response: ServerResponse, path: string) {
    if (await handleOwnTokenApi(request, response, path, options)) return;
    if (!bearerMatches(request, options.adminApiToken)) {
      sendJson(response, 401, { error: "unauthorized" });
      return;
    }
    if (path.startsWith("/api/telegram/")) {
      await handleTelegramNumberApi(request, response, path, telegramNumberRoutes);
      return;
    }
    if (await handleInboxReaderApi(request, response, path, inboxReaderRoutes)) return;
    if (request.method === "POST" && path === "/api/contacts/fill-from-chats") {
      const { apply } = z.object({ apply: z.boolean().default(false) }).parse(JSON.parse((await readBody(request)) || "{}"));
      sendJson(response, 200, await options.fillContactBook(apply));
      return;
    }
    if (await handleStaffApi(request, response, path, options)) return;
    if (await handleAccountApi(request, response, path, options)) return;
    await handleAccountAction(request, response, path, options);
  }

  return createServer((request, response) => {
    handle(request, response).catch(error => {
      console.error("connection request failed", error);
      sendJson(response, error instanceof z.ZodError ? 400 : 500, {});
    });
  }).listen(options.port, options.host);
}

const respondIoChatSchema = z.object({ phone: z.string().regex(/^\+\d{8,15}$/) });

/**
 * Routes with their own tokens, which the admin token does not open:
 * Learning Center reads only the WhatsApp LID → number pairs, and the Respond.io adapter only opens private chats.
 * Returns false for any other path.
 */
async function handleOwnTokenApi(request: IncomingMessage, response: ServerResponse, path: string, options: ConnectionServerOptions): Promise<boolean> {
  if (request.method === "GET" && path === "/api/whatsapp/lid-phones") {
    if (options.whatsappBridgeDatabase === null || options.lidPhonesApiToken === null) {
      sendJson(response, 404, { error: "not found" });
      return true;
    }
    if (!bearerMatches(request, options.lidPhonesApiToken)) {
      sendJson(response, 401, { error: "unauthorized" });
      return true;
    }
    sendJson(response, 200, { pairs: readWhatsAppLidPhones(options.whatsappBridgeDatabase) });
    return true;
  }
  if (request.method !== "POST" || path !== "/api/respond-io/chats") return false;
  if (options.respondIoApiToken === null) {
    sendJson(response, 404, { error: "not found" });
    return true;
  }
  if (!bearerMatches(request, options.respondIoApiToken)) {
    sendJson(response, 401, { error: "unauthorized" });
    return true;
  }
  const body = respondIoChatSchema.safeParse(JSON.parse((await readBody(request)) || "{}"));
  if (!body.success) {
    sendJson(response, 400, { error: "phone must be + and 8 to 15 digits" });
    return true;
  }
  let chat: NewRespondIoChat;
  try {
    chat = await options.openRespondIoChat(body.data.phone);
  } catch (error) {
    if (!(error instanceof BridgeLoginError)) throw error;
    console.error(`WhatsApp bridge failed while opening a Respond.io chat (status ${error.status})`);
    sendJson(response, 502, { error: "WhatsApp bridge could not open the chat. Check the connection and try again." });
    return true;
  }
  sendJson(response, "room" in chat ? 200 : 404, "room" in chat ? chat : { error: chat.refused });
  return true;
}

/** Who may sign in to the messenger (admin token checked by the caller). Returns false for any other path. */
async function handleStaffApi(request: IncomingMessage, response: ServerResponse, path: string, options: ConnectionServerOptions): Promise<boolean> {
  if (request.method === "GET" && path === "/api/staff") {
    const staff = await options.staff.list();
    sendJson(response, 200, { staff: staff.map(userId => userId.slice(1, userId.indexOf(":"))) });
    return true;
  }
  const staffAction = path.match(/^\/api\/staff\/([^/]+)\/(grant|revoke)$/);
  if (!staffAction) return false;
  const userId = staffUserId(staffAction[1] ?? "", options.serverName);
  if (request.method !== "POST" || !userId) {
    sendJson(response, 404, { error: "not found" });
    return true;
  }
  const granted = staffAction[2] === "grant";
  await options.staff.set(userId, granted);
  console.log(`${userId} ${granted ? "granted" : "revoked"} by Directory`);
  options.onStaffChanged(userId, granted);
  sendJson(response, 200, { granted });
  return true;
}

/**
 * The WhatsApp phone's macro on its signed relink address: GET gives the pairing
 * code or nothing, POST …/unbanned says WhatsApp lifted the ban. Returns false
 * for any other path or method.
 */
async function handleRelinkPhone(request: IncomingMessage, response: ServerResponse, path: string, options: ConnectionServerOptions): Promise<boolean> {
  const relinkRoute = path.match(/^\/relink\/([A-Za-z0-9_.-]+)(\/unbanned)?$/);
  if (!relinkRoute?.[1] || request.method !== (relinkRoute[2] ? "POST" : "GET")) return false;
  const target = readRelinkToken(relinkRoute[1], options.connectionSecret);
  if (!target) {
    send(response, 404, "text/plain; charset=utf-8", "");
    return true;
  }
  const owner = accountOwnerId("whatsapp", target.accountName, options.serverName);
  // Plain text so MacroDroid can store the body in a variable; empty means "nothing to do".
  const answer = relinkRoute[2] ? ((await options.relink.releaseBan(owner, target.loginId)) ? "ok" : "") : (options.relink.pendingCode(owner, new Date(), target.loginId) ?? "");
  send(response, 200, "text/plain; charset=utf-8", answer);
  return true;
}

/** Directory's list of accounts, a WhatsApp relink link, and Delete (admin token checked by the caller). Returns false for any other path. */
async function handleAccountApi(request: IncomingMessage, response: ServerResponse, path: string, options: ConnectionServerOptions): Promise<boolean> {
  if (request.method === "GET" && path === "/api/accounts") {
    const accounts = await options.registry.list();
    sendJson(response, 200, {
      accounts: await Promise.all(
        accounts.map(async account => {
          const login = primaryLogin(await options.provisioning[account.bridge.name].logins(account.ownerId));
          return {
            bridge: account.bridge.name,
            accountName: account.accountName,
            displayName: account.displayName,
            connectedAs: login && !login.loggedOut ? login.name : null,
            relinking: options.relink.isRelinking(account.ownerId),
          };
        }),
      ),
    });
    return true;
  }
  const relinkLink = path.match(/^\/api\/accounts\/whatsapp\/([^/]+)\/relink-link$/)?.[1];
  if (request.method === "GET" && relinkLink && accountNamePattern.test(relinkLink)) {
    const loginId = new URL(request.url ?? "/", "http://connection").searchParams.get("login_id") ?? undefined;
    if (loginId !== undefined) {
      const owner = accountOwnerId("whatsapp", relinkLink, options.serverName);
      if (!/^\d{7,15}$/.test(loginId) || !(await options.provisioning.whatsapp.logins(owner)).some(item => item.id === loginId)) {
        sendJson(response, 404, { error: "Unknown WhatsApp login" });
        return true;
      }
    }
    sendJson(response, 200, { url: `${options.publicUrl}/relink/${createRelinkToken(relinkLink, options.connectionSecret, loginId)}` });
    return true;
  }
  const deleted = path.match(/^\/api\/accounts\/(whatsapp|telegram)\/([^/]+)$/);
  if (request.method === "DELETE" && deleted?.[2] && accountNamePattern.test(deleted[2])) {
    const result = await options.deletion.delete(deleted[1] as BridgeName, deleted[2]);
    sendJson(response, result.status, result.body);
    return true;
  }
  return false;
}

/** A connection link for an account, or its disconnect; anything else on /api is not found. */
async function handleAccountAction(request: IncomingMessage, response: ServerResponse, path: string, options: ConnectionServerOptions): Promise<void> {
  const action = path.match(/^\/api\/accounts\/(whatsapp|telegram)\/([^/]+)\/(invite|disconnect)$/);
  const bridge = action?.[1] as BridgeName | undefined;
  const accountName = action?.[2] ?? "";
  if (request.method !== "POST" || !bridge || !accountNamePattern.test(accountName)) {
    sendJson(response, 404, { error: "not found" });
    return;
  }
  if (action?.[3] === "disconnect") {
    await options.provisioning[bridge].logoutAll(accountOwnerId(bridge, accountName, options.serverName));
    sendJson(response, 200, { disconnected: true });
    return;
  }
  const body = inviteRequestSchema.parse(JSON.parse((await readBody(request)) || "{}"));
  await options.registry.register({ bridge, accountName, displayName: body.displayName });
  const expiresAt = new Date(Date.now() + body.validHours * 3_600_000);
  const token = createConnectionToken({ bridge, accountName, expiresAt }, options.connectionSecret);
  sendJson(response, 200, { url: `${options.publicUrl}/connect/${token}`, expiresAt: expiresAt.toISOString() });
}
const connectRequestSchema = z.object({
  flow: z.enum(["qr", "phone"]).default("qr"),
  fields: z.record(z.string(), z.string()).optional(),
});

const inviteRequestSchema = z.object({
  displayName: z.string().trim().min(1).max(200),
  validHours: z.number().int().min(1).max(24 * 14).default(72),
});

/** The browser gets the QR already drawn as SVG instead of the raw login token. */
type ConnectionWireView = Exclude<ConnectionView, { state: "scan" }> | { state: "scan"; qrSvg: string };

async function toWire(view: ConnectionView): Promise<ConnectionWireView> {
  if (view.state !== "scan") return view;
  return { state: "scan", qrSvg: await QRCode.toString(view.qrData, { type: "svg", margin: 1 }) };
}

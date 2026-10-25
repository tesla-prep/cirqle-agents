import type { IncomingMessage, ServerResponse } from "node:http";

import { z } from "zod";

import type { TelegramDefaultsRollout } from "../telegram-numbers/telegram-defaults-rollout.js";
import { numberDefaultsSchema } from "../telegram-numbers/telegram-number-defaults.js";
import type { TeacherSignInLink, TelegramNumberPool } from "../telegram-numbers/telegram-number-pool.js";
import { bioMaxLength, nameMaxLength, usernamePattern } from "../telegram-numbers/telegram-number-profile.js";
import {
  telegramNumberAccountName,
  type TelegramNumberAccountName,
} from "../telegram-numbers/telegram-number-records.js";
import { TelegramNumberPoolError } from "../telegram-numbers/telegram-number-settings.js";
import { privacySettingsSchema } from "../telegram-numbers/telegram-privacy-settings.js";
import { createConnectionToken } from "./connection-link.js";
import { readBody, send, sendJson } from "./http-exchange.js";
import { createTeacherSignInToken, readTeacherSignInToken } from "./teacher-sign-in-link.js";
import { invalidTeacherLinkHtml, teacherSignInPageHtml } from "./teacher-sign-in-page.js";

export interface TelegramNumberRoutesOptions {
  pool: TelegramNumberPool;
  rollout: TelegramDefaultsRollout;
  publicUrl: string;
  connectionSecret: string;
}

const linkValidHours = 72;

/** Directory uids, as in team-staff-registry.ts. */
const uidPattern = /^[a-z][a-z0-9._-]{2,31}$/;

/**
 * Directory's API for the teacher number pool (bearer token checked by the caller):
 *
 *   GET  /api/telegram/numbers                          every number with its status
 *   POST /api/telegram/numbers {phone, cloudPassword?}  adds a number, returns the QR link that connects it
 *   POST /api/telegram/numbers/<name>/connect-link      a new QR link, for a number that lost its connection
 *   POST /api/telegram/numbers/<name>/cloud-password    the number's current cloud password, for an administrator
 *   GET  /api/telegram/teachers/<uid>                   the teacher's number, or null
 *   POST /api/telegram/teachers/<uid>/issue             gives a free number, returns the teacher's link
 *   POST /api/telegram/teachers/<uid>/link              a new link for the teacher
 *   POST /api/telegram/teachers/<uid>/take-back         takes the number back
 *   GET  /api/telegram/numbers/<name>/profile           Edit profile: Directory's profile and Telegram's, with the photo
 *   PUT  /api/telegram/numbers/<name>/profile           sets it at once
 *   POST /api/telegram/numbers/<name>/profile/restore   puts Directory's profile back after a change in Telegram
 *   GET  /api/telegram/numbers/<name>/privacy           the number's privacy, set and current
 *   PUT  /api/telegram/numbers/<name>/privacy           sets it at once; the periodic check keeps it
 *   GET  /api/telegram/defaults                         the starting profile and privacy
 *   PUT  /api/telegram/defaults
 *   GET  /api/telegram/defaults/apply                   Apply to all and its progress, or null
 *   POST /api/telegram/defaults/apply {scope}           starts it in the background
 *   GET  /api/telegram/events?log=&after=               profile and privacy changes, for Directory's History
 *
 * Bodies that change something name the administrator as `actor`, for History.
 */
export async function handleTelegramNumberApi(
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  options: TelegramNumberRoutesOptions,
): Promise<void> {
  try {
    if (path === "/api/telegram/numbers" && request.method === "GET") {
      sendJson(response, 200, { numbers: await options.pool.list() });
      return;
    }
    if (path === "/api/telegram/numbers" && request.method === "POST") {
      const body = addNumberSchema.parse(JSON.parse((await readBody(request)) || "{}"));
      const accountName = await options.pool.add(body.phone, body.cloudPassword);
      sendJson(response, 200, { accountName, ...connectLink(accountName, options) });
      return;
    }
    if (path === "/api/telegram/defaults") {
      if (request.method === "PUT") {
        const body = defaultsBodySchema.parse(JSON.parse((await readBody(request)) || "{}"));
        sendJson(response, 200, { defaults: await options.pool.setDefaults(body.defaults, body.actor) });
      } else {
        sendJson(response, 200, { defaults: await options.pool.defaults() });
      }
      return;
    }
    if (path === "/api/telegram/defaults/apply") {
      if (request.method === "POST") {
        const body = rolloutBodySchema.parse(JSON.parse((await readBody(request)) || "{}"));
        sendJson(response, 200, { rollout: await options.rollout.start(body.scope, body.actor) });
      } else {
        sendJson(response, 200, { rollout: options.rollout.view() });
      }
      return;
    }
    if (path === "/api/telegram/events" && request.method === "GET") {
      const query = new URL(request.url ?? "/", "http://connection").searchParams;
      sendJson(response, 200, await options.pool.events(query.get("log") ?? undefined, Number(query.get("after") ?? "0") || 0));
      return;
    }
    const setting = path.match(/^\/api\/telegram\/numbers\/(tg-\d{6,15})\/(profile|profile\/restore|privacy)$/);
    if (setting?.[1]) {
      const accountName = telegramNumberAccountName(setting[1]);
      const kind = `${request.method} ${setting[2]}`;
      if (kind === "GET profile") {
        sendJson(response, 200, await options.pool.profileOf(accountName));
      } else if (kind === "PUT profile") {
        const body = profileEditSchema.parse(JSON.parse((await readBody(request, 4 * 1024 * 1024)) || "{}"));
        const photo = body.photo.kind === "jpeg" ? { kind: "jpeg" as const, jpeg: Buffer.from(body.photo.jpegBase64, "base64"), source: body.photo.source } : body.photo;
        sendJson(response, 200, await options.pool.editProfile(accountName, { ...body, photo }, body.actor));
      } else if (kind === "POST profile/restore") {
        sendJson(response, 200, await options.pool.restoreProfile(accountName, actorSchema.parse(JSON.parse((await readBody(request)) || "{}")).actor));
      } else if (kind === "GET privacy") {
        sendJson(response, 200, await options.pool.privacyOf(accountName));
      } else if (kind === "PUT privacy") {
        const body = privacyBodySchema.parse(JSON.parse((await readBody(request)) || "{}"));
        sendJson(response, 200, await options.pool.setPrivacy(accountName, body.settings, body.actor));
      } else {
        sendJson(response, 404, { error: "not found" });
      }
      return;
    }
    const numberAction = path.match(/^\/api\/telegram\/numbers\/(tg-\d{6,15})\/(connect-link|cloud-password)$/);
    if (numberAction?.[1] && request.method === "POST") {
      const accountName = telegramNumberAccountName(numberAction[1]);
      sendJson(
        response,
        200,
        numberAction[2] === "connect-link"
          ? connectLink(accountName, options)
          : { cloudPassword: await options.pool.cloudPasswordOf(accountName) },
      );
      return;
    }
    const teacher = path.match(/^\/api\/telegram\/teachers\/([^/]+)(?:\/(issue|link|take-back))?$/);
    const uid = teacher?.[1] ?? "";
    if (!teacher || !uidPattern.test(uid)) {
      sendJson(response, 404, { error: "not found" });
      return;
    }
    const action = teacher[2];
    if (!action && request.method === "GET") {
      sendJson(response, 200, { number: (await options.pool.forTeacher(uid)) ?? null });
    } else if (action === "issue" && request.method === "POST") {
      const body = issueSchema.parse(JSON.parse((await readBody(request, 4 * 1024 * 1024)) || "{}"));
      const photo = body.photoJpegBase64 ? Buffer.from(body.photoJpegBase64, "base64") : undefined;
      const link = await options.pool.issue(uid, { firstName: body.firstName, lastName: body.lastName, photo }, linkValidHours, body.actor);
      sendJson(response, 200, { number: (await options.pool.forTeacher(uid)) ?? null, ...teacherLink(link, options) });
    } else if (action === "link" && request.method === "POST") {
      sendJson(response, 200, teacherLink(await options.pool.renewTeacherLink(uid, linkValidHours), options));
    } else if (action === "take-back" && request.method === "POST") {
      sendJson(response, 200, { takenBack: await options.pool.takeBack(uid, actorSchema.parse(JSON.parse((await readBody(request)) || "{}")).actor) });
    } else {
      sendJson(response, 404, { error: "not found" });
    }
  } catch (error) {
    // Pool errors are meant for the admin: Directory shows them as they are, and so are fields Directory let through.
    if (error instanceof z.ZodError) {
      sendJson(response, 409, { error: error.issues.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("; ") });
      return;
    }
    if (!(error instanceof TelegramNumberPoolError)) throw error;
    sendJson(response, 409, { error: error.message, retryAt: error.retryAt?.toISOString() ?? null });
  }
}

/** The teacher's page: `/teacher/<token>`, its state (`/status`) and the Start button (`/start`). */
export async function handleTeacherSignIn(
  request: IncomingMessage,
  response: ServerResponse,
  token: string,
  action: string | undefined,
  options: TelegramNumberRoutesOptions,
): Promise<void> {
  const link = readTeacherSignInToken(token, options.connectionSecret);
  if (!link) {
    if (action) sendJson(response, 200, { state: "closed" });
    else send(response, 404, "text/html; charset=utf-8", invalidTeacherLinkHtml);
    return;
  }
  if (!action && request.method === "GET") {
    send(response, 200, "text/html; charset=utf-8", teacherSignInPageHtml);
  } else if (action === "/status" && request.method === "POST") {
    sendJson(response, 200, await options.pool.teacherSignIn(link));
  } else if (action === "/start" && request.method === "POST") {
    sendJson(response, 200, await options.pool.startTeacherSignIn(link));
  } else {
    sendJson(response, 405, {});
  }
}

function connectLink(accountName: TelegramNumberAccountName, options: TelegramNumberRoutesOptions) {
  const expiresAt = new Date(Date.now() + linkValidHours * 3_600_000);
  const token = createConnectionToken({ bridge: "telegram", accountName, expiresAt }, options.connectionSecret);
  return { url: `${options.publicUrl}/connect/${token}`, expiresAt: expiresAt.toISOString() };
}

function teacherLink(link: TeacherSignInLink, options: TelegramNumberRoutesOptions) {
  return {
    url: `${options.publicUrl}/teacher/${createTeacherSignInToken(link, options.connectionSecret)}`,
    expiresAt: link.expiresAt.toISOString(),
  };
}

const addNumberSchema = z.object({
  phone: z.string().trim().min(7).max(20),
  cloudPassword: z.string().min(1).max(200).optional(),
});

/** The administrator, for History; a Directory from before VLA-211 sends none. */
const actor = z.string().trim().min(1).max(64).default("system");
const actorSchema = z.object({ actor });

const issueSchema = z.object({
  actor,
  firstName: z.string().trim().min(1).max(64),
  lastName: z.string().trim().max(64).default(""),
  photoJpegBase64: z.string().max(4 * 1024 * 1024).optional(),
});

const profileEditSchema = z.object({
  actor,
  firstName: z.string().trim().min(1).max(nameMaxLength),
  lastName: z.string().trim().max(nameMaxLength).default(""),
  bio: z.string().trim().max(bioMaxLength).default(""),
  /** "@anna_cirqle", "anna_cirqle", or empty for none. */
  username: z
    .string()
    .nullable()
    .transform(value => (value ?? "").trim().replace(/^@/, "").toLowerCase() || null)
    .refine(value => value === null || usernamePattern.test(value), "a username is 5 to 32 letters a to z, digits and _"),
  photo: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("keep") }),
    z.object({ kind: z.literal("logo") }),
    z.object({ kind: z.literal("jpeg"), jpegBase64: z.string().min(1).max(4 * 1024 * 1024), source: z.enum(["directory", "upload"]) }),
  ]),
});

const privacyBodySchema = z.object({ actor, settings: privacySettingsSchema });
const defaultsBodySchema = z.object({ actor, defaults: numberDefaultsSchema });
const rolloutBodySchema = z.object({
  actor,
  scope: z.object({ privacy: z.boolean(), freeProfiles: z.boolean(), teacherProfiles: z.boolean() }),
});

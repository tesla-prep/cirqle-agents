import type { IncomingMessage, ServerResponse } from "node:http";

import { z } from "zod";

import {
  TelegramNumberPoolError,
  type TeacherSignInLink,
  type TelegramNumberPool,
} from "../telegram-numbers/telegram-number-pool.js";
import {
  telegramNumberAccountName,
  type TelegramNumberAccountName,
} from "../telegram-numbers/telegram-number-records.js";
import { createConnectionToken } from "./connection-link.js";
import { readBody, send, sendJson } from "./http-exchange.js";
import { createTeacherSignInToken, readTeacherSignInToken } from "./teacher-sign-in-link.js";
import { invalidTeacherLinkHtml, teacherSignInPageHtml } from "./teacher-sign-in-page.js";

export interface TelegramNumberRoutesOptions {
  pool: TelegramNumberPool;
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
      const link = await options.pool.issue(uid, { firstName: body.firstName, lastName: body.lastName, photo }, linkValidHours);
      sendJson(response, 200, { number: (await options.pool.forTeacher(uid)) ?? null, ...teacherLink(link, options) });
    } else if (action === "link" && request.method === "POST") {
      sendJson(response, 200, teacherLink(await options.pool.renewTeacherLink(uid, linkValidHours), options));
    } else if (action === "take-back" && request.method === "POST") {
      sendJson(response, 200, { takenBack: await options.pool.takeBack(uid) });
    } else {
      sendJson(response, 404, { error: "not found" });
    }
  } catch (error) {
    // Pool errors are meant for the admin: Directory shows them as they are.
    if (!(error instanceof TelegramNumberPoolError)) throw error;
    sendJson(response, 409, { error: error.message });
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

const issueSchema = z.object({
  firstName: z.string().trim().min(1).max(64),
  lastName: z.string().trim().max(64).default(""),
  photoJpegBase64: z.string().max(4 * 1024 * 1024).optional(),
});

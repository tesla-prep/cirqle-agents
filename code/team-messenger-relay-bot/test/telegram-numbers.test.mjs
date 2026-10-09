import assert from "node:assert/strict";
import test from "node:test";

import { createConnectionToken } from "../dist/account-connection/connection-link.js";
import { createTeacherSignInToken, readTeacherSignInToken } from "../dist/account-connection/teacher-sign-in-link.js";
import { loginCodeIn } from "../dist/telegram-numbers/telegram-login-codes.js";
import { telegramNumberAccountName } from "../dist/telegram-numbers/telegram-number-records.js";
import { openTelegramNumberSecrets, sealTelegramNumberSecrets } from "../dist/telegram-numbers/telegram-number-secrets.js";
import { newTeacherDevice, telegramNumberStatus } from "../dist/telegram-numbers/telegram-number-status.js";
import { teacherUsernameCandidates } from "../dist/telegram-numbers/telegram-teacher-profile.js";

const secret = "s".repeat(40);
const issuedAt = "2026-10-09T10:00:00.000Z";

test("a teacher's link names the number and the issue it belongs to", () => {
  const expiresAt = new Date("2026-10-12T10:00:00Z");
  const token = createTeacherSignInToken({ accountName: "tg-447877300139", issuedAt, expiresAt }, secret);
  assert.deepEqual(readTeacherSignInToken(token, secret, new Date("2026-10-10T00:00:00Z")), {
    accountName: "tg-447877300139",
    issuedAt,
    expiresAt,
  });
  assert.equal(readTeacherSignInToken(token, secret, new Date("2026-10-13T00:00:00Z")), undefined);
  assert.equal(readTeacherSignInToken(token, "x".repeat(40)), undefined);
});

test("a connection link is never read as a teacher's link", () => {
  const expiresAt = new Date("2099-01-01T00:00:00Z");
  const connection = createConnectionToken({ bridge: "telegram", accountName: "tg-447877300139", expiresAt }, secret);
  assert.equal(readTeacherSignInToken(connection, secret), undefined);
});

test("a number's secrets open only with the key that sealed them", () => {
  const key = Buffer.alloc(32, 7);
  const sealed = sealTelegramNumberSecrets({ session: "session-string", cloudPassword: "p4ss" }, key);
  assert.ok(!sealed.includes("session-string"));
  assert.deepEqual(openTelegramNumberSecrets(sealed, key), { session: "session-string", cloudPassword: "p4ss" });
  assert.throws(() => openTelegramNumberSecrets(sealed, Buffer.alloc(32, 8)));
});

test("the number's account name is its digits", () => {
  assert.equal(telegramNumberAccountName("+44 7877 300139"), "tg-447877300139");
});

test("login codes are read from Telegram's messages in English and Russian", () => {
  assert.equal(loginCodeIn("Login code: 71583. Do not give this code to anyone"), "71583");
  assert.equal(
    loginCodeIn("Код для входа в Ваш аккаунт Telegram: 53123. Не давайте код никому"),
    "53123",
  );
  assert.equal(loginCodeIn("New login. Dear Andrey, we detected a login on 09/10/2026"), undefined);
});

test("usernames: first name, then full name, then numbered, in Latin letters", () => {
  assert.deepEqual(teacherUsernameCandidates({ firstName: "Anna", lastName: "Ivanova" }).slice(0, 3), [
    "anna_cirqle",
    "anna_ivanova_cirqle",
    "anna_ivanova_cirqle2",
  ]);
  assert.equal(teacherUsernameCandidates({ firstName: "Анна-Мария", lastName: "Йорк" })[1], "anna_mariya_york_cirqle");
  assert.equal(teacherUsernameCandidates({ firstName: "José", lastName: "" })[0], "jose_cirqle");
  for (const username of teacherUsernameCandidates({ firstName: "Maximilian-Alexander", lastName: "Featherstonehaugh" })) {
    assert.match(username, /^[a-z][a-z0-9_]{3,30}[a-z0-9]$/);
  }
});

const device = (name, createdAt, ours = false) => ({ hash: name, name, ours, createdAt: new Date(createdAt) });
const bridge = device("mautrix-telegram", "2026-10-08T22:19:48Z", true);
const healthy = { bridgeConnected: true, serviceSessionAlive: true, frozen: false, cloudPassword: "ours", devices: [bridge], username: null };
const number = { accountName: "tg-447877300139", phone: "+447877300139", serviceSessionSince: "2026-10-09T09:00:00Z" };
const teacher = { uid: "anna", firstName: "Anna", lastName: "Ivanova", issuedAt, linkExpiresAt: "2026-10-12T10:00:00Z" };

test("a number moves from connecting to free to the teacher and back", () => {
  assert.equal(telegramNumberStatus({ ...number, serviceSessionSince: undefined }, { ...healthy, bridgeConnected: false }, false), "not-connected");
  assert.equal(telegramNumberStatus({ ...number, serviceSessionSince: undefined }, healthy, false), "connecting");
  assert.equal(telegramNumberStatus({ ...number, serviceSessionSince: undefined }, healthy, true), "setup-failed");
  assert.equal(telegramNumberStatus(number, healthy, false), "free");
  assert.equal(telegramNumberStatus({ ...number, teacher }, healthy, false), "waiting");
  assert.equal(
    telegramNumberStatus({ ...number, teacher: { ...teacher, signInOpenedAt: "2026-10-09T11:00:00Z" } }, { ...healthy, cloudPassword: "none" }, false),
    "signing-in",
  );
  const signedIn = { ...number, teacher: { ...teacher, signedInAt: "2026-10-09T11:01:00Z" } };
  const phone = device("Samsung Galaxy S23 · Telegram Android", "2026-10-09T11:00:30Z");
  assert.equal(telegramNumberStatus(signedIn, { ...healthy, devices: [bridge, phone] }, false), "with-teacher");
  assert.equal(telegramNumberStatus(signedIn, healthy, false), "teacher-left");
  assert.equal(telegramNumberStatus({ ...number, takenBackAt: "2026-11-01T00:00:00Z" }, healthy, false), "taking-back");
});

test("losing the bridge or the service session, a freeze, or a strange cloud password are problems", () => {
  const signedIn = { ...number, teacher: { ...teacher, signedInAt: "2026-10-09T11:01:00Z" } };
  assert.equal(telegramNumberStatus(signedIn, { ...healthy, bridgeConnected: false }, false), "disconnected");
  assert.equal(telegramNumberStatus(signedIn, { ...healthy, serviceSessionAlive: false }, false), "disconnected");
  assert.equal(telegramNumberStatus(signedIn, { ...healthy, frozen: true }, false), "frozen");
  assert.equal(telegramNumberStatus(signedIn, { ...healthy, cloudPassword: "foreign" }, false), "foreign-password");
});

test("the teacher's sign-in is a person's device that appeared after Start", () => {
  const openedAt = new Date("2026-10-09T11:00:00Z");
  const registrationPhone = device("Samsung Galaxy S23 · Telegram Android", "2026-10-08T22:15:11Z");
  const teacherPhone = device("iPhone 15 · Telegram iOS", "2026-10-09T11:02:00Z");
  assert.equal(newTeacherDevice([bridge, registrationPhone], openedAt), undefined);
  assert.equal(newTeacherDevice([bridge, registrationPhone, teacherPhone], openedAt), teacherPhone);
  assert.equal(newTeacherDevice([device("mautrix-telegram", "2026-10-09T11:05:00Z", true)], openedAt), undefined);
});

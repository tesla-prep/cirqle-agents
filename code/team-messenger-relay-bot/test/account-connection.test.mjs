import assert from "node:assert/strict";
import test from "node:test";

import { createConnectionToken, readConnectionToken } from "../dist/account-connection/connection-link.js";
import { connectionViewFor } from "../dist/account-connection/connection-view.js";
import { loadRelayBotConfiguration } from "../dist/config.js";
import { withRegisteredAccount } from "../dist/connected-account-registry.js";
import { accountSpaceName, parseAccountOwnerId } from "../dist/matrix-ids.js";
import { staffUserId, withStaffMember } from "../dist/team-staff-registry.js";

const secret = "s".repeat(40);
const now = new Date("2026-10-06T12:00:00Z");
const tomorrow = new Date("2026-10-07T12:00:00Z");

test("a connection link names the messenger and the account it was issued for", () => {
  const token = createConnectionToken({ bridge: "whatsapp", accountName: "main", expiresAt: tomorrow }, secret);
  assert.deepEqual(readConnectionToken(token, secret, now), {
    bridge: "whatsapp",
    accountName: "main",
    expiresAt: tomorrow,
  });
});

test("a connection link works for Directory uids with dots and dashes", () => {
  const token = createConnectionToken({ bridge: "telegram", accountName: "ivan.petrov-2", expiresAt: tomorrow }, secret);
  assert.equal(readConnectionToken(token, secret, now)?.accountName, "ivan.petrov-2");
  assert.deepEqual(parseAccountOwnerId("@account_telegram_ivan.petrov-2:messenger.test", "messenger.test"), {
    bridge: "telegram",
    accountName: "ivan.petrov-2",
  });
});

test("a connection link cannot be edited, used after expiry, or verified with another secret", () => {
  const token = createConnectionToken({ bridge: "telegram", accountName: "anna", expiresAt: tomorrow }, secret);
  const [, signature] = token.split(".");
  const forged = `${Buffer.from(`telegram:petr.${tomorrow.getTime() / 1000}`).toString("base64url")}.${signature}`;
  assert.equal(readConnectionToken(forged, secret, now), undefined);
  assert.equal(readConnectionToken(token, secret, new Date("2026-10-08T00:00:00Z")), undefined);
  assert.equal(readConnectionToken(token, "x".repeat(40), now), undefined);
  assert.equal(readConnectionToken("not-a-token", secret, now), undefined);
  assert.equal(readConnectionToken(`${token}.extra`, secret, now), undefined);
});

test("bridge login steps become what the connection page shows", () => {
  const step = { login_id: "l1", step_id: "s" };
  assert.deepEqual(
    connectionViewFor({ ...step, type: "display_and_wait", display_and_wait: { type: "qr", data: "tg://login?token=abc" } }),
    { state: "scan", qrData: "tg://login?token=abc" },
  );
  assert.deepEqual(
    connectionViewFor({ ...step, type: "display_and_wait", display_and_wait: { type: "code", data: "CWJY-K19P" } }),
    { state: "code", code: "CWJY-K19P" },
  );
  assert.deepEqual(
    connectionViewFor({
      ...step,
      type: "user_input",
      user_input: { fields: [{ type: "phone_number", id: "phone", name: "Phone number" }] },
    }),
    {
      state: "input",
      fields: [{ id: "phone", type: "phone_number", label: "Номер телефона в международном формате, например +447700900123" }],
    },
  );
  assert.deepEqual(
    connectionViewFor({
      ...step,
      type: "user_input",
      user_input: { fields: [{ type: "select", id: "x", name: "Pick", description: "Choose one" }] },
    }).fields[0].label,
    "Choose one",
  );
  assert.deepEqual(connectionViewFor({ ...step, type: "complete" }), { state: "connected", accountName: "" });
  assert.equal(connectionViewFor({ ...step, type: "cookies" }).state, "error");
});

test("account owners are read back from their Matrix ids only on this server", () => {
  assert.deepEqual(parseAccountOwnerId("@account_telegram_anna_k:messenger.test", "messenger.test"), {
    bridge: "telegram",
    accountName: "anna_k",
  });
  assert.equal(parseAccountOwnerId("@account_telegram_anna:other.server", "messenger.test"), undefined);
  assert.equal(parseAccountOwnerId("@account_signal_anna:messenger.test", "messenger.test"), undefined);
  assert.equal(parseAccountOwnerId("@anna:messenger.test", "messenger.test"), undefined);
});

test("an account's space is named after the messenger and its Directory name", () => {
  assert.equal(accountSpaceName("whatsapp", "Приёмная"), "WhatsApp · Приёмная");
  assert.equal(accountSpaceName("telegram", "Анна Иванова"), "Telegram · Анна Иванова");
});

test("registering an account again updates its name instead of duplicating it", () => {
  const anna = { bridge: "telegram", accountName: "anna", displayName: "Анна" };
  const main = { bridge: "whatsapp", accountName: "main", displayName: "Основной номер" };
  assert.deepEqual(withRegisteredAccount([anna], main), [anna, main]);
  assert.deepEqual(withRegisteredAccount([anna, main], { ...anna, displayName: "Анна Иванова" }), [
    { ...anna, displayName: "Анна Иванова" },
    main,
  ]);
  assert.deepEqual(withRegisteredAccount([anna], { ...anna, bridge: "whatsapp" }), [
    anna,
    { ...anna, bridge: "whatsapp" },
  ]);
});

test("Directory grants and revokes staff by uid, never a bridge or service account", () => {
  assert.equal(staffUserId("ivan.petrov", "messenger.test"), "@ivan.petrov:messenger.test");
  assert.equal(staffUserId("account_telegram_anna", "messenger.test"), undefined);
  assert.equal(staffUserId("relay-bot", "messenger.test"), undefined);
  assert.equal(staffUserId("Anna", "messenger.test"), undefined);
  assert.equal(staffUserId("anna:other.server", "messenger.test"), undefined);

  const anna = "@anna:messenger.test";
  const petr = "@petr:messenger.test";
  assert.deepEqual(withStaffMember([anna], petr, true), [anna, petr]);
  assert.deepEqual(withStaffMember([anna, petr], anna, true), [petr, anna]);
  assert.deepEqual(withStaffMember([anna, petr], anna, false), [petr]);
  assert.deepEqual(withStaffMember([petr], anna, false), [petr]);
});

const environment = {
  TEAM_MESSENGER_HOMESERVER_URL: "http://localhost:8008/",
  TEAM_MESSENGER_SERVER_NAME: "messenger.test",
  TEAM_MESSENGER_AS_TOKEN: "a".repeat(64),
  TEAM_MESSENGER_HS_TOKEN: "b".repeat(64),
  TEAM_MESSENGER_LEARNING_CENTER_AS_TOKEN: "l".repeat(64),
  TEAM_MESSENGER_LEARNING_CENTER_HS_TOKEN: "m".repeat(64),
  TEAM_MESSENGER_STAFF: "@anna:messenger.test, @petr:messenger.test",
  TEAM_MESSENGER_TELEGRAM_PROVISIONING_URL: "http://127.0.0.1:29317",
  TEAM_MESSENGER_TELEGRAM_PROVISIONING_SECRET: "t".repeat(32),
  TEAM_MESSENGER_WHATSAPP_PROVISIONING_URL: "http://127.0.0.1:29318/",
  TEAM_MESSENGER_WHATSAPP_PROVISIONING_SECRET: "w".repeat(32),
  TEAM_MESSENGER_TELEGRAM_API_ID: "35531642",
  TEAM_MESSENGER_TELEGRAM_API_HASH: "0123456789abcdef0123456789abcdef",
  TEAM_MESSENGER_TELEGRAM_SECRETS_KEY: "ab".repeat(32),
  TEAM_MESSENGER_CONNECTION_SECRET: secret,
  TEAM_MESSENGER_CONNECTION_PUBLIC_URL: "https://connect.example.com/",
  TEAM_MESSENGER_ADMIN_API_TOKEN: "d".repeat(40),
};

test("configuration covers both bridges, the connection page and the staff list", () => {
  const configuration = loadRelayBotConfiguration(environment);
  assert.equal(configuration.homeserverUrl, "http://localhost:8008");
  assert.equal(configuration.relayBotId, "@relay-bot:messenger.test");
  assert.equal(configuration.bridgeProvisioning.whatsapp.url, "http://127.0.0.1:29318");
  assert.equal(configuration.connection.publicUrl, "https://connect.example.com");
  assert.equal(configuration.connection.listen.port, 9020);
  assert.deepEqual([...configuration.initialStaff], ["@anna:messenger.test", "@petr:messenger.test"]);
  assert.deepEqual(configuration.telegramNumbers.app, { apiId: 35531642, apiHash: "0123456789abcdef0123456789abcdef" });
  assert.equal(configuration.telegramNumbers.secretsKey.length, 32);
  assert.equal(configuration.telegramNumbers.checkIntervalMs, 300_000);
});

test("configuration refuses a short admin API token or a malformed staff id", () => {
  assert.throws(() => loadRelayBotConfiguration({ ...environment, TEAM_MESSENGER_ADMIN_API_TOKEN: "short" }));
  assert.throws(() => loadRelayBotConfiguration({ ...environment, TEAM_MESSENGER_STAFF: "anna" }));
  assert.throws(() => loadRelayBotConfiguration({ ...environment, TEAM_MESSENGER_TELEGRAM_SECRETS_KEY: "ab".repeat(16) }));
});

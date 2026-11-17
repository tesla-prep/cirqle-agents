import assert from "node:assert/strict";
import test from "node:test";

import { readConnectionToken } from "../dist/account-connection/connection-link.js";
import { startConnectionServer } from "../dist/account-connection/connection-server.js";
import {
  WhatsAppRelink,
  codeDue,
  createRelinkToken,
  readRelinkToken,
  relinkBackoffMs,
  relinkDue,
  whatsAppBlock,
} from "../dist/whatsapp-relink.js";

const secret = "s".repeat(40);
const now = new Date("2026-10-07T12:00:00Z");

test("a relink address names one WhatsApp account and only works with its own secret", () => {
  const token = createRelinkToken("wa-8126dd7f", secret);
  assert.equal(readRelinkToken(token, secret), "wa-8126dd7f");
  assert.equal(readRelinkToken(token, "x".repeat(40)), undefined);
  const [payload, signature] = token.split(".");
  const other = Buffer.from("relink:whatsapp:main").toString("base64url");
  assert.equal(readRelinkToken(`${other}.${signature}`, secret), undefined);
  assert.equal(readRelinkToken(`${payload}.${signature}.extra`, secret), undefined);
});

test("a relink address cannot be used as a connection link", () => {
  assert.equal(readConnectionToken(createRelinkToken("main", secret), secret, now), undefined);
});

test("a logged-out account is relinked at once, then after a growing pause", () => {
  assert.equal(relinkDue(undefined, now), true);
  assert.equal(relinkDue({ inProgress: true, nextTryAt: new Date(0) }, now), false);
  assert.equal(relinkDue({ inProgress: false, nextTryAt: new Date(now.getTime() + 1) }, now), false);
  assert.equal(relinkDue({ inProgress: false, nextTryAt: now }, now), true);
  assert.deepEqual([1, 2, 3, 7].map(relinkBackoffMs), [300_000, 900_000, 3_600_000, 3_600_000]);
});

test("a pairing code handed to the phone is held back for three minutes", () => {
  assert.equal(codeDue(undefined, now), true);
  assert.equal(codeDue(new Date(now.getTime() - 60_000), now), false);
  assert.equal(codeDue(new Date(now.getTime() - 180_000), now), true);
});

const owner = "@account_whatsapp_wa-e7d32330:messenger.localhost";
const account = { bridge: { name: "whatsapp" }, accountName: "wa-e7d32330", displayName: "SMS USA (NY)", ownerId: owner };
const loggedOut = (error, extra = {}) => ({ id: "15550008834", name: "+15550008834", loggedOut: true, state: "BAD_CREDENTIALS", error, ...extra });

function relinkWith(logins, accountData = new Map(), delivered = () => true) {
  const calls = { codes: 0, alerts: [], numbers: [] };
  const client = {
    ownAccountData: async type => structuredClone(accountData.get(type)),
    setOwnAccountData: async (type, content) => void accountData.set(type, structuredClone(content)),
  };
  const provisioning = {
    logins: async () => logins.current,
    startLogin: async () => {
      calls.codes += 1;
      return { login_id: "relink", step_id: "phone", type: "user_input" };
    },
    continueLogin: async (_owner, _step, input) => {
      calls.numbers.push(input.phone_number);
      throw new Error("no phone in tests");
    },
  };
  const relink = new WhatsAppRelink({ list: async () => [account] }, provisioning, client, async text => {
    calls.alerts.push(text);
    return delivered();
  });
  return { relink, calls, accountData };
}

test("a ban, a locked phone or an unexplained logout is a ban; an unlinked device is not", () => {
  for (const error of ["wa-temporary-ban", "wa-main-device-gone", "wa-unknown-logout"]) {
    assert.equal(whatsAppBlock(loggedOut(error), now)?.reason, error);
  }
  assert.equal(whatsAppBlock(loggedOut("wa-logged-out"), now), undefined);
  assert.equal(whatsAppBlock({ ...loggedOut("wa-main-device-gone"), loggedOut: false }, now), undefined);
});

test("a restriction holds relinking until it ends", () => {
  const until = new Date(now.getTime() + 3_600_000);
  assert.deepEqual(whatsAppBlock(loggedOut("wa-logged-out", { restrictedUntil: until }), now), { reason: "restricted", until });
  assert.equal(whatsAppBlock(loggedOut("wa-logged-out", { restrictedUntil: new Date(now.getTime() - 1) }), now), undefined);
});

test("a banned number gets no pairing codes and one alert, until it connects again", async () => {
  const logins = { current: [loggedOut("wa-main-device-gone")] };
  const { relink, calls } = relinkWith(logins);
  await relink.check(now);
  await relink.check(new Date(now.getTime() + 86_400_000));
  assert.equal(calls.codes, 0);
  assert.equal(calls.alerts.length, 1);
  assert.match(calls.alerts[0], /SMS USA \(NY\).*…8834.*Request review/);
  assert.doesNotMatch(calls.alerts[0], /15550008834/);

  logins.current = [loggedOut("wa-not-logged-in")];
  await relink.check(new Date(now.getTime() + 2 * 86_400_000));
  assert.equal(calls.codes, 0, "a bridge restart does not lift the hold");

  logins.current = [{ ...loggedOut(undefined), loggedOut: false, state: "CONNECTED" }];
  await relink.check(now);
  logins.current = [loggedOut("wa-logged-out")];
  await relink.check(now);
  assert.equal(calls.codes, 1);
  assert.equal(calls.alerts.length, 1);
});

test("a restricted number is told once, connected or not, and relinked once the restriction ends", async () => {
  const until = new Date(now.getTime() + 3_600_000);
  const logins = { current: [{ ...loggedOut(undefined, { restrictedUntil: until }), loggedOut: false, state: "CONNECTED" }] };
  const { relink, calls } = relinkWith(logins);
  await relink.check(now);
  logins.current = [loggedOut("wa-logged-out", { restrictedUntil: until })];
  await relink.check(now);
  assert.equal(calls.codes, 0);
  assert.equal(calls.alerts.length, 1);
  assert.match(calls.alerts[0], /до 2026-10-07 13:00 UTC/);
  await relink.check(until);
  assert.equal(calls.codes, 1);
});

test("a ban stays held, and is not told again, by a new bot after the bridge forgot it", async () => {
  const logins = { current: [loggedOut("wa-main-device-gone")] };
  const first = relinkWith(logins);
  await first.relink.check(now);
  assert.equal(first.calls.alerts.length, 1);

  logins.current = [loggedOut("wa-not-logged-in")];
  const restarted = relinkWith(logins, first.accountData);
  await restarted.relink.check(now);
  assert.equal(restarted.calls.codes, 0);
  assert.equal(restarted.calls.alerts.length, 0);

  logins.current = [{ ...loggedOut(undefined), loggedOut: false, state: "CONNECTED" }];
  await restarted.relink.check(now);
  assert.deepEqual(first.accountData.get("com.cirqle.team_messenger.whatsapp_holds"), { logins: {} });
});

test("an alert that did not go through is sent again on the next check, codes stay held", async () => {
  const logins = { current: [loggedOut("wa-temporary-ban")] };
  let sent = false;
  const { relink, calls } = relinkWith(logins, new Map(), () => sent);
  await relink.check(now);
  sent = true;
  await relink.check(now);
  await relink.check(now);
  assert.equal(calls.alerts.length, 2);
  assert.equal(calls.codes, 0);
});

test("a later restriction does not cut a ban short", async () => {
  const logins = { current: [loggedOut("wa-main-device-gone")] };
  const { relink, calls } = relinkWith(logins);
  await relink.check(now);
  const until = new Date(now.getTime() + 60_000);
  logins.current = [loggedOut("wa-not-logged-in", { restrictedUntil: until })];
  await relink.check(now);
  logins.current = [loggedOut("wa-not-logged-in")];
  await relink.check(until);
  assert.equal(calls.codes, 0);
  assert.equal(calls.alerts.length, 1);
});

test("an alert that did not go through goes once the stack restarted and the bridge forgot the ban", async () => {
  const logins = { current: [loggedOut("wa-main-device-gone")] };
  const first = relinkWith(logins, new Map(), () => false);
  await first.relink.check(now);
  logins.current = [loggedOut("wa-not-logged-in")];
  const restarted = relinkWith(logins, first.accountData);
  await restarted.relink.check(now);
  await restarted.relink.check(now);
  assert.equal(restarted.calls.alerts.length, 1);
  assert.match(restarted.calls.alerts[0], /WhatsApp вышел на телефоне/);
  assert.equal(restarted.calls.codes, 0);
});

test("a temporary ban is not lifted by connecting or an error, only by CONNECTED", async () => {
  const logins = { current: [loggedOut("wa-temporary-ban")] };
  const { relink, calls, accountData } = relinkWith(logins);
  await relink.check(now);
  for (const state of ["CONNECTING", "UNKNOWN_ERROR"]) {
    logins.current = [{ ...loggedOut("wa-connection-failed"), loggedOut: false, state }];
    await relink.check(now);
  }
  logins.current = [loggedOut("wa-temporary-ban")];
  await relink.check(now);
  assert.equal(calls.alerts.length, 1);
  assert.equal(calls.codes, 0);
  logins.current = [{ ...loggedOut(undefined), loggedOut: false, state: "CONNECTED" }];
  await relink.check(now);
  assert.deepEqual(accountData.get("com.cirqle.team_messenger.whatsapp_holds"), { logins: {} });
});

test("a banned number does not stop another number of the same inbox from relinking, in either order", async () => {
  const banned = loggedOut("wa-main-device-gone");
  const unlinked = { ...loggedOut("wa-logged-out"), id: "15550001111", name: "+15550001111" };
  for (const order of [[banned, unlinked], [unlinked, banned]]) {
    const { relink, calls } = relinkWith({ current: order });
    await relink.check(now);
    assert.deepEqual(calls.numbers, ["+15550001111"]);
  }
});

const settle = () => new Promise(resolve => setImmediate(resolve));

test("no codes for a ban until the phone says it is lifted, then the usual relinking until CONNECTED", async () => {
  const logins = { current: [loggedOut("wa-main-device-gone")] };
  const { relink, calls, accountData } = relinkWith(logins);
  await relink.check(now);
  await relink.check(new Date(now.getTime() + 86_400_000));
  assert.equal(calls.codes, 0);

  assert.equal(await relink.releaseBan(owner), true);
  await relink.check(now);
  await settle();
  assert.deepEqual(calls.numbers, ["+15550008834"]);
  await relink.check(new Date(Date.now() + 60_000));
  assert.equal(calls.codes, 1, "a failed code waits out the usual pause");
  await relink.check(new Date(Date.now() + 6 * 60_000));
  assert.equal(calls.codes, 2, "and is asked for again, as WhatsApp may first want the number verified by SMS");

  logins.current = [{ ...loggedOut(undefined), loggedOut: false, state: "CONNECTED" }];
  await relink.check(now);
  assert.deepEqual(accountData.get("com.cirqle.team_messenger.whatsapp_holds"), { logins: {} });
});

test("the phone saying the ban is lifted changes nothing when no number is banned", async () => {
  const restrictedUntil = new Date(now.getTime() + 3_600_000);
  const { relink, calls } = relinkWith({ current: [loggedOut("wa-logged-out", { restrictedUntil })] });
  await relink.check(now);
  assert.equal(await relink.releaseBan(owner), false);
  await relink.check(now);
  assert.equal(calls.codes, 0);
});

test("a hold stored before the phone could report an unban stays held", async () => {
  const accountData = new Map([
    ["com.cirqle.team_messenger.whatsapp_holds", { logins: { "15550008834": { reason: "wa-main-device-gone", until: null, alerted: true } } }],
  ]);
  const { relink, calls } = relinkWith({ current: [loggedOut("wa-not-logged-in")] }, accountData);
  await relink.check(now);
  assert.equal(calls.codes, 0);
  assert.equal(calls.alerts.length, 0);
});

test("the phone reports an unban with POST on its own signed relink address", async t => {
  const released = [];
  const server = startConnectionServer({
    host: "127.0.0.1",
    port: 0,
    serverName: "messenger.localhost",
    connectionSecret: secret,
    relink: { pendingCode: () => undefined, releaseBan: async who => (released.push(who), released.length === 1) },
    telegramNumbers: {},
  });
  t.after(() => server.close());
  await new Promise(resolve => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}/relink/`;
  const token = createRelinkToken("wa-e7d32330", secret);

  const first = await fetch(`${base}${token}/unbanned`, { method: "POST" });
  assert.equal(first.status, 200);
  assert.equal(await first.text(), "ok");
  assert.equal(await (await fetch(`${base}${token}/unbanned`, { method: "POST" })).text(), "");
  assert.deepEqual(released, [owner, owner]);

  assert.equal((await fetch(`${base}${createRelinkToken("wa-e7d32330", "x".repeat(40))}/unbanned`, { method: "POST" })).status, 404);
  assert.equal((await fetch(`${base}${token}/unbanned`)).status, 404);
  assert.equal(released.length, 2);
});

test("the phone repeating POST /unbanned keeps the pause of a failed attempt", async t => {
  const logins = { current: [loggedOut("wa-main-device-gone")] };
  const { relink, calls } = relinkWith(logins);
  const server = startConnectionServer({
    host: "127.0.0.1",
    port: 0,
    serverName: "messenger.localhost",
    connectionSecret: secret,
    relink,
    telegramNumbers: {},
  });
  t.after(() => server.close());
  await new Promise(resolve => server.once("listening", resolve));
  const unbanned = `http://127.0.0.1:${server.address().port}/relink/${createRelinkToken("wa-e7d32330", secret)}/unbanned`;

  await relink.check(now);
  assert.equal(await (await fetch(unbanned, { method: "POST" })).text(), "ok");
  await relink.check(now);
  await settle();
  assert.equal(calls.codes, 1);

  assert.equal(await (await fetch(unbanned, { method: "POST" })).text(), "ok");
  await relink.check(new Date(Date.now() + 60_000));
  assert.equal(calls.codes, 1);
  await relink.check(new Date(Date.now() + 6 * 60_000));
  assert.equal(calls.codes, 2);
});

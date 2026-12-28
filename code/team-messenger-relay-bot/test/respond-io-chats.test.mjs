import assert from "node:assert/strict";
import test from "node:test";

import { WhatsAppFirstChats } from "../dist/whatsapp-first-chats.js";
import { numberForNewChat, openRespondIoChat } from "../dist/respond-io-chats.js";
import { BridgeLoginError, BridgeProvisioningClient } from "../dist/account-connection/bridge-provisioning-client.js";

test("Element and Respond.io share a durable first-chat reservation across numbers", async () => {
  let data;
  const guard = () => new WhatsAppFirstChats({
    ownAccountData: async () => structuredClone(data),
    setOwnAccountData: async (_, content) => { data = structuredClone(content); },
  }, "test", null);
  const one = guard();
  let calls = 0;
  const create = async () => ({ id: String(++calls) });
  const a = login("1111"), b = login("2222");
  await assert.rejects(one.open({ ...a, restrictedUntil: new Date(Date.now() + 60_000) }, "+12345678", create), /restricted/);
  const results = await Promise.allSettled([one.open(a, "+12345678", create), one.open(b, "12345678", create)]);
  assert.deepEqual(results.map(item => item.status), ["fulfilled", "rejected"]);
  assert.equal(calls, 1);
  assert.equal(JSON.stringify(data).includes("12345678"), false);
  await assert.rejects(guard().open(b, "+12345678", create), /1111/);
  Object.values(data)[0].until = Date.now() - 1;
  await guard().open(b, "+12345678", create);
  assert.equal(calls, 2);
});

test("a slow WhatsApp opening neither stalls another contact nor rolls back its claim", async () => {
  let data;
  const guard = new WhatsAppFirstChats({
    ownAccountData: async () => structuredClone(data),
    setOwnAccountData: async (_, content) => { data = structuredClone(content); },
  }, "test", null, 2 * 3_600_000);
  const slow = Promise.withResolvers();
  const first = guard.open(login("1111"), "+12345678", () => slow.promise);
  const duplicate = guard.open(login("1111"), "12345678", () => assert.fail("duplicate create"));
  await new Promise(resolve => setImmediate(resolve));
  const result = await guard.open(login("2222"), "+12345679", async () => ({ id: "ok" }));
  assert.equal(result.id, "ok");
  slow.resolve(undefined);
  await Promise.all([first, duplicate]);
  const claims = Object.values(data);
  assert.equal(claims.length, 1);
  assert.equal(claims[0].inbox, "2222");
  assert.ok(claims[0].until - Date.now() <= 2 * 3_600_000);
});

const account = (bridge, accountName) => ({ bridge: { name: bridge }, accountName, displayName: accountName, ownerId: `@account_${bridge}_${accountName}:s` });
const login = (id, loggedOut = false) => ({ id, name: `+${id}`, loggedOut });

test("a first message goes out from the first switched-on WhatsApp number that is connected", () => {
  const [main, sales, telegram, personal] = [account("whatsapp", "main"), account("whatsapp", "sales"), account("telegram", "anna"), account("whatsapp", "andrey")];
  const accounts = [telegram, main, sales, personal];
  const logins = new Map([
    [main, [login("16463313251", true)]],
    [sales, [login("14695550000")]],
    [personal, [login("13026180314")]],
    [telegram, [login("447700900123")]],
  ]);
  const on = inboxes => new Set(inboxes);
  // Main #1 is logged out, so Sales; Andrey's personal number is off.
  assert.deepEqual(numberForNewChat(accounts, on(["whatsapp/main", "whatsapp/sales"]), logins), {
    account: sales,
    inbox: "whatsapp/sales",
    loginId: "14695550000",
  });
  assert.equal(numberForNewChat(accounts, on(["whatsapp/main", "telegram/anna"]), logins), undefined);
  assert.equal(numberForNewChat(accounts, on([]), logins), undefined);
  // Directory's order decides between two connected numbers.
  assert.equal(numberForNewChat(accounts, on(["whatsapp/andrey", "whatsapp/sales"]), logins)?.inbox, "whatsapp/sales");
  logins.set(sales, [{ ...login("14695550000"), restrictedUntil: new Date(Date.now() + 60_000) }]);
  assert.equal(numberForNewChat(accounts, on(["whatsapp/sales"]), logins), undefined);
});

test("a missing bridge login or a proxy 404 cannot establish that the recipient is absent", async t => {
  const bridge = new BridgeProvisioningClient("http://bridge.invalid", "test");
  const resolve = () => bridge.resolvePerson("@sales:example.org", "+15550001234", true, "15550000001");
  let reply = { errcode: "M_NOT_FOUND", error: "number is not on WhatsApp" };
  t.mock.method(globalThis, "fetch", async () => Response.json(reply, { status: 404 }));
  assert.equal(await resolve(), undefined);
  reply = { errcode: "M_NOT_FOUND", error: "Login not found" };
  await assert.rejects(resolve(), /Login not found/);
  reply = { error: "unknown route" };
  await assert.rejects(resolve(), /unknown route/);
});

test("only a missing contact is reported as absent on WhatsApp", async () => {
  const sales = account("whatsapp", "sales");
  let prepared = 0;
  const open = result => openRespondIoChat({
    registry: { list: async () => [sales] },
    respondIo: { inboxes: async () => new Set(["whatsapp/sales"]) },
    whatsapp: { logins: async () => [login("14695550000")], resolvePerson: async () => {
      if (result instanceof Error) throw result;
      return result;
    } },
    prepareChat: async () => { prepared += 1; },
  }, "+15550001234");
  const missing = { refused: "Contact is not on WhatsApp" };
  assert.deepEqual(await open(undefined), missing);
  assert.deepEqual(await open(new BridgeLoginError("not found", true, 404)), missing);
  for (const status of [401, 403, 429, 500, 503]) {
    const failure = new BridgeLoginError("internal", false, status);
    await assert.rejects(open(failure), error => error === failure);
  }
  await assert.rejects(open({ id: "resolved" }), /did not return a chat room/);
  await assert.rejects(open(new Error("network down")), /network down/);
  assert.equal(prepared, 0);
});

test("a restricted first number hands a new contact to the next one, whose reservation keeps the contact there", async () => {
  const [main, sales] = [account("whatsapp", "main"), account("whatsapp", "sales")];
  const logins = new Map([[main.ownerId, [login("1111")]], [sales.ownerId, [login("2222")]]]);
  const restrict = (owner, minutes) => { logins.get(owner)[0].restrictedUntil = minutes ? new Date(Date.now() + minutes * 60_000) : undefined; };
  let data;
  const guard = new WhatsAppFirstChats({
    ownAccountData: async () => structuredClone(data),
    setOwnAccountData: async (_, content) => { data = structuredClone(content); },
  }, "test", null);
  const open = phone => openRespondIoChat({
    registry: { list: async () => [main, sales] },
    respondIo: { inboxes: async () => new Set(["whatsapp/main", "whatsapp/sales"]) },
    whatsapp: {
      logins: async owner => logins.get(owner),
      resolvePerson: async (owner, identifier, _, loginId) =>
        guard.open(logins.get(owner).find(entry => entry.id === loginId), identifier, async () => ({ dm_room_mxid: `!dm-${loginId}:s` })),
    },
    prepareChat: async () => {},
  }, phone);
  restrict(main.ownerId, 60);
  assert.deepEqual(await open("+15550001234"), { room: "!dm-2222:s", inbox: "whatsapp/sales" });
  // The first number is free again, but the contact stays reserved for the second for 48 hours.
  restrict(main.ownerId, 0);
  assert.match((await open("+15550001234")).refused, /reserved for WhatsApp …2222/);
  // With every number restricted, Respond.io is told why.
  restrict(main.ownerId, 60);
  restrict(sales.ownerId, 60);
  assert.deepEqual(await open("+15550009999"), { refused: "no number switched on for Respond.io is connected to WhatsApp without a new-chat restriction" });
});

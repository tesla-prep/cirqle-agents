import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";

import { bookNumber, ContactBook, contactEventType } from "../dist/contact-book.js";
import { chatContact, fillBookFromChats } from "../dist/contact-book-seed.js";
import { handleClientApi } from "../dist/element-chats/client-api-proxy.js";
import { ElementChatRefusal } from "../dist/element-chats/element-chats.js";

const server = "messenger.test";
const anna = `@anna:${server}`;
const bot = `@relay-bot:${server}`;

/** The homeserver as the book sees it: the bot's account data and one room's state. */
function homeserver() {
  const accountData = new Map();
  const state = new Map();
  const calls = [];
  let clock = 1000;
  const client = {
    ownAccountData: async type => accountData.get(type),
    setOwnAccountData: async (type, content) => void accountData.set(type, content),
    createPrivateRoom: async name => {
      calls.push(["create", name]);
      return "!book";
    },
    roomState: async (room, asUser) => {
      assert.equal(asUser, bot);
      return [...state.values()].filter(event => event.room === room).map(({ room: _room, ...event }) => event);
    },
    sendState: async (room, type, stateKey, content, asUser) => {
      calls.push(["state", stateKey, content, asUser]);
      state.set(`${room}|${type}|${stateKey}`, { room, type, state_key: stateKey, content, origin_server_ts: clock++ });
    },
  };
  return { client, calls, accountData, book: new ContactBook(client, server) };
}

test("a number is kept in E.164 however it is typed, and needs its country code", () => {
  assert.equal(bookNumber("+1 (469) 555-12.34"), "+14695551234");
  assert.equal(bookNumber("+7 918 188 88 77"), "+79181888877");
  assert.equal(bookNumber("4695551234"), undefined);
  assert.equal(bookNumber("+1234567"), undefined);
  assert.equal(bookNumber("+1234567890123456"), undefined);
  assert.equal(bookNumber("+1 469 555 abc"), undefined);
});

test("contacts are added, renamed, given a new number and deleted, one state event per number", async () => {
  const { book, calls, accountData } = homeserver();
  assert.deepEqual(await book.list(), []);
  const long = "qa-Alexandra Konstantinopolskaya-Vasilyeva Junior";
  const added = await book.save(anna, { number: "+1 469 555 0123", name: `  ${long} ` });
  assert.deepEqual([added.number, added.name, added.changed_by], ["+14695550123", long, anna]);
  assert.deepEqual(accountData.get("com.cirqle.team_messenger.contact_book"), { room_id: "!book" });
  assert.deepEqual(calls.at(-1), ["state", "+14695550123", { name: long, changed_by: anna }, bot]);

  await assert.rejects(book.save(anna, { number: "+14695550123", name: "Other" }), error =>
    error instanceof ElementChatRefusal && error.status === 409 && error.message === `+14695550123 is already in contacts as «${long}»`);
  await assert.rejects(book.save(anna, { number: "4695550123", name: "Other" }), error => error.status === 400);
  await assert.rejects(book.save(anna, { number: "+79181888877", name: " " }), error => error.message === "Type a name");
  await assert.rejects(book.save(anna, { number: "+79181888877", name: "X", previousNumber: "+10000000000" }), error => error.status === 404);

  await book.save(anna, { number: "+14695550123", name: "qa-Alexandra", previousNumber: "+1 469 555 0123" });
  await book.save(anna, { number: "+7 918 188 8877", name: "qa-Alexandra", previousNumber: "+14695550123" });
  assert.deepEqual(calls.at(-1), ["state", "+14695550123", { changed_by: anna }, bot]);
  const listed = await book.list();
  assert.deepEqual(listed.map(contact => [contact.number, contact.name, contact.changed_by]), [["+79181888877", "qa-Alexandra", anna]]);
  assert.ok(listed[0].changed_at > 1000);

  await book.save(anna, { number: "+14695550123", name: "qa-Boris" });
  await assert.rejects(book.save(anna, { number: "+14695550123", name: "qa-Alexandra", previousNumber: "+79181888877" }), error => error.status === 409);
  await book.remove(anna, "+7 918 188 8877");
  await assert.rejects(book.remove(anna, "+79181888877"), error => error.status === 404);
  assert.deepEqual((await book.list()).map(contact => contact.number), ["+14695550123"]);
  assert.equal(calls.filter(call => call[0] === "create").length, 1);
});

test("two changes at once cannot both take the same free number", async () => {
  const { book } = homeserver();
  const results = await Promise.allSettled([
    book.save(anna, { number: "+14695550123", name: "qa-One" }),
    book.save(anna, { number: "+14695550123", name: "qa-Two" }),
  ]);
  assert.deepEqual(results.map(result => result.status), ["fulfilled", "rejected"]);
  assert.deepEqual((await book.list()).map(contact => contact.name), ["qa-One"]);
});

test("only the Directory uids Learning Center sent may edit", async () => {
  const { book } = homeserver();
  assert.equal(await book.canEdit(anna), false);
  await book.setEditors(["anna", "first.l", "anna"]);
  assert.deepEqual(await book.editors(), ["anna", "first.l"]);
  assert.equal(await book.canEdit(anna), true);
  assert.equal(await book.canEdit(`@first.l:${server}`), true);
  assert.equal(await book.canEdit(`@anna:other.test`), false);
  assert.equal(await book.canEdit(`@boris:${server}`), false);
});

const dm = (chatId, name) => [
  { type: "m.bridge", state_key: "b", content: { "com.beeper.room_type": "dm", channel: { id: chatId } } },
  ...(name === undefined ? [] : [{ type: "m.room.name", state_key: "", content: { name } }]),
];

test("a private chat gives its person's number and the chat's name; groups and Telegram give none", () => {
  const lids = new Map([["195799069757505", "+14695551234"]]);
  assert.deepEqual(chatContact(dm("14695550123@s.whatsapp.net", "qa-Anna (WA)"), lids), { number: "+14695550123", name: "qa-Anna" });
  assert.deepEqual(chatContact(dm("195799069757505@lid", "qa-Lid Person"), lids), { number: "+14695551234", name: "qa-Lid Person" });
  assert.deepEqual(chatContact(dm("14695550123@s.whatsapp.net", ""), lids), { number: "+14695550123", name: "+14695550123" });
  assert.equal(chatContact(dm("1@lid", "Unknown LID"), lids), undefined);
  assert.equal(chatContact(dm("447877300139", "qa-Telegram"), lids), undefined);
  assert.equal(chatContact([{ type: "m.bridge", state_key: "b", content: { channel: { id: "120363000000000001@g.us" } } }], lids), undefined);
});

test("the first fill adds the people of every number's chats, never changes what the book has, and only counts without apply", async () => {
  const { book, client } = homeserver();
  await book.save(anna, { number: "+14695550001", name: "qa-Kept" });
  const rooms = {
    "@account_whatsapp_wa-1:messenger.test": { "!a": dm("14695550001@s.whatsapp.net", "qa-From chat"), "!b": dm("14695550002@s.whatsapp.net", "qa-First") },
    "@account_whatsapp_wa-2:messenger.test": { "!c": dm("14695550002@s.whatsapp.net", "qa-Second"), "!g": [] },
  };
  const deps = {
    client: {
      ...client,
      joinedRooms: async owner => Object.keys(rooms[owner]),
      roomState: async (room, asUser) => (room === "!book" ? client.roomState(room, asUser) : Object.values(rooms).find(byRoom => byRoom[room])[room]),
    },
    registry: { list: async () => Object.keys(rooms).map(ownerId => ({ ownerId })) },
    book,
    serverName: server,
    lidPhones: () => new Map(),
  };
  assert.deepEqual(await fillBookFromChats(deps, false), { chats: 3, numbers: 2, alreadyInBook: 1, added: 0 });
  assert.equal((await book.list()).length, 1);
  assert.deepEqual(await fillBookFromChats(deps, true), { chats: 3, numbers: 2, alreadyInBook: 1, added: 1 });
  assert.deepEqual((await book.list()).map(contact => [contact.number, contact.name, contact.changed_by]), [
    ["+14695550001", "qa-Kept", anna],
    ["+14695550002", "qa-First", bot],
  ]);
});

/** The relay bot's client API with the homeserver's whoami answered here. */
async function clientApi(book, staff) {
  const learningCenterToken = "lc-token-for-tests";
  const http = createServer((request, response) => {
    void handleClientApi(request, response, { homeserverUrl: "http://homeserver.test", serverName: server, chats: {}, book, staff: { list: async () => staff }, learningCenterToken });
  });
  await new Promise(resolve => http.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${http.address().port}/_matrix/client/unstable/com.cirqle/contacts`;
  const call = async (path, body, { token = "anna-token", userId } = {}) => {
    const query = userId ? `?user_id=${encodeURIComponent(userId)}` : "";
    const response = await fetch(`${base}${path}${query}`, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  return { call, learningCenterToken, close: () => http.close() };
}

test("staff read the book, editors change it, Learning Center changes it for the employee it names", async t => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith("http://homeserver.test/_matrix/client/v3/account/whoami")) {
      const token = init.headers.Authorization;
      return token === "Bearer anna-token" ? Response.json({ user_id: anna }) : token === "Bearer boris-token" ? Response.json({ user_id: `@boris:${server}` }) : new Response("{}", { status: 401 });
    }
    return realFetch(url, init);
  };
  const { book } = homeserver();
  const api = await clientApi(book, [anna]);
  t.after(() => {
    globalThis.fetch = realFetch;
    api.close();
  });

  assert.deepEqual(await api.call("", {}), { status: 200, body: { contacts: [], can_edit: false } });
  assert.equal((await api.call("", {}, { token: "boris-token" })).status, 403);
  assert.equal((await api.call("", {}, { token: "nobody" })).status, 401);
  const refused = await api.call("/save", { number: "+14695550123", name: "qa-Anna" });
  assert.deepEqual(refused, { status: 403, body: { errcode: "M_FORBIDDEN", error: "You can't change contacts" } });
  assert.equal((await api.call("/editors", { editors: ["anna"] })).status, 403);

  const lc = { token: api.learningCenterToken };
  assert.deepEqual(await api.call("/editors", { editors: ["anna", "@bad"] }, lc), { status: 200, body: { editors: ["anna"] } });
  const saved = await api.call("/save", { number: "+1 469 555 0123", name: "qa-Anna" });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.contact.number, "+14695550123");
  assert.equal((await api.call("", {})).body.can_edit, true);
  assert.deepEqual(await api.call("/save", { number: "+14695550123", name: "qa-Again" }), {
    status: 409,
    body: { errcode: "M_UNKNOWN", error: "+14695550123 is already in contacts as «qa-Anna»" },
  });

  // Learning Center: no whoami, the employee from user_id, whether or not they are messenger staff.
  const boris = { ...lc, userId: `@boris:${server}` };
  const renamed = await api.call("/save", { number: "+14695550123", name: "qa-Anna Renamed", previous_number: "+14695550123" }, boris);
  assert.deepEqual([renamed.status, renamed.body.contact.changed_by], [200, `@boris:${server}`]);
  assert.equal((await api.call("", {}, boris)).body.can_edit, true);
  assert.equal((await api.call("", {}, lc)).status, 400);
  assert.equal((await api.call("", {}, { ...lc, userId: "@boris:other.test" })).status, 400);
  assert.deepEqual(await api.call("/delete", { number: "+14695550123" }, boris), { status: 200, body: {} });
  assert.deepEqual(await api.call("/delete", { number: "+14695550123" }, boris), {
    status: 404,
    body: { errcode: "M_NOT_FOUND", error: "This contact is no longer in contacts" },
  });
  assert.deepEqual((await book.list()).map(contact => contact.number), []);
  assert.equal(contactEventType, "com.cirqle.team_messenger.contact");
});

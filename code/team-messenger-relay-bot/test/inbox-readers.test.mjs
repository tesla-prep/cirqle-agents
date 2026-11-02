import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";

import { handleInboxReaderApi } from "../dist/account-connection/inbox-reader-routes.js";
import { ConnectedAccountRegistry } from "../dist/connected-account-registry.js";
import {
  InboxReaderRegistry,
  inboxIdOf,
  readersOf,
  withInboxReaders,
  withReader,
  withReaderInboxes,
} from "../dist/inbox-readers.js";
import { RespondIoInboxRegistry } from "../dist/respond-io-inboxes.js";
import { chatReaders } from "../dist/staff-membership.js";
import { TeamRoomSetup } from "../dist/team-room-setup.js";
import { TeamStaffRegistry } from "../dist/team-staff-registry.js";

const server = "messenger.test";
const user = localpart => `@${localpart}:${server}`;
const [anna, petr, olga, teacher] = ["anna", "petr", "olga", "maria"].map(user);
const main = "whatsapp/main";
const maria = "telegram/tg-447700900123";

test("an inbox Directory has not set yet is read by all staff", () => {
  assert.equal(inboxIdOf("telegram", "tg-447700900123"), maria);
  assert.deepEqual(readersOf({}, main, [anna, petr]), [anna, petr]);
  assert.deepEqual(readersOf({ [main]: [petr] }, main, [anna, petr]), [petr]);
  assert.deepEqual(readersOf({ [main]: [] }, main, [anna, petr]), []);
});

test("a person's inboxes are set as a whole list, and setting them again changes nothing", () => {
  const staff = [anna, petr];
  const once = withReaderInboxes({ [main]: [petr, anna] }, [main, maria], staff, anna, new Set([maria]));
  assert.deepEqual(once, { [main]: [petr], [maria]: [anna, petr] });
  assert.deepEqual(withReaderInboxes(once, [main, maria], staff, anna, new Set([maria])), once);
  assert.deepEqual(withReaderInboxes(once, [main, maria], staff, anna, new Set()), { [main]: [petr], [maria]: [petr] });
});

test("an inbox's readers are set as a whole list; other inboxes keep theirs", () => {
  const once = withInboxReaders({ [main]: [anna] }, maria, [petr, olga, petr]);
  assert.deepEqual(once, { [main]: [anna], [maria]: [petr, olga] });
  assert.deepEqual(withInboxReaders(once, maria, [petr, olga]), once);
  assert.deepEqual(withInboxReaders(once, maria, []), { [main]: [anna], [maria]: [] });
});

test("issuing a number makes the teacher a reader of its inbox, taking it back removes them", () => {
  const staff = [anna, petr];
  const issued = withReader({}, maria, staff, teacher, true);
  assert.deepEqual(issued, { [maria]: [anna, petr, teacher] });
  assert.deepEqual(withReader(issued, maria, staff, teacher, true), issued);
  assert.deepEqual(withReader(issued, maria, staff, teacher, false), { [maria]: [anna, petr] });
});

test("a chat is for the readers of every account joined to it", () => {
  const owner = name => user(`account_${name}`);
  const readers = new Map([
    [owner("whatsapp_main"), new Set([anna])],
    [owner("telegram_maria"), new Set([petr])],
  ]);
  const member = (userId, membership) => ({ type: "m.room.member", state_key: userId, content: { membership } });
  assert.deepEqual(chatReaders([member(owner("telegram_maria"), "join")], owner("telegram_maria"), readers), new Set([petr]));
  assert.deepEqual(
    chatReaders([member(owner("telegram_maria"), "join"), member(owner("whatsapp_main"), "join")], owner("telegram_maria"), readers),
    new Set([petr, anna]),
  );
  assert.deepEqual(
    chatReaders([member(owner("whatsapp_main"), "invite"), member(anna, "join")], owner("telegram_maria"), readers),
    new Set([petr]),
  );
});

/**
 *   whatsapp/main  chat !wa   readers: unset (all staff)     -> anna, petr, Learning Center
 *                  private chat !wa-dm, inbox on for Respond.io -> the same plus @respond-io (groups never get it)
 *   telegram/maria chat !tg   readers: petr, olga (not staff) -> petr, Learning Center; anna removed
 *                  777000 chat                               -> nobody
 *   whatsapp/main  private chat !wa-other of another login it was joined to -> left as it is
 */
test("reconcile keeps each inbox's chats to its readers who are staff", async () => {
  const lcReader = user("learning-center");
  const accounts = [
    { bridge: "whatsapp", accountName: "main", displayName: "Main" },
    { bridge: "telegram", accountName: "maria", displayName: "Maria" },
  ];
  const waOwner = user("account_whatsapp_main");
  const tgOwner = user("account_telegram_maria");
  const respondIo = user("respond-io");
  const portal = [
    { type: "m.room.create", state_key: "", content: {} },
    { type: "m.bridge", state_key: "x", content: {} },
  ];
  const rooms = new Map([
    ["!wa", { state: portal, members: new Map([[waOwner, "join"], [user("whatsapp_1"), "join"]]) }],
    [
      "!wa-dm",
      {
        state: [portal[0], { type: "m.bridge", state_key: "x", content: { "com.beeper.room_type": "dm" } }],
        members: new Map([[waOwner, "join"], [user("whatsapp_2"), "join"]]),
      },
    ],
    ["!tg", { state: portal, members: new Map([[tgOwner, "join"], [anna, "join"], [lcReader, "join"], [respondIo, "join"]]) }],
    [
      "!wa-other",
      {
        state: [portal[0], { type: "m.bridge", state_key: "x", content: { "com.beeper.room_type": "dm", channel: { "fi.mau.receiver": "15559999" } } }],
        members: new Map([[waOwner, "join"], [user("whatsapp_3"), "join"]]),
      },
    ],
    ["!codes", { state: [...portal, { type: "m.room.member", state_key: user("telegram_777000"), content: {} }], members: new Map([[tgOwner, "join"], [petr, "join"]]) }],
  ]);
  const accountData = {
    "com.cirqle.team_messenger.accounts": { accounts },
    "com.cirqle.team_messenger.staff": { staff: [anna, petr] },
    "com.cirqle.team_messenger.readers": { inboxes: { "telegram/maria": [petr, olga] } },
    "com.cirqle.team_messenger.respond_io": { inboxes: [main] },
  };
  const client = {
    ownAccountData: async type => accountData[type],
    setOwnAccountData: async (type, content) => void (accountData[type] = content),
    pendingInvites: async () => new Map(),
    joinedRooms: async owner => [...rooms].filter(([, { members }]) => members.get(owner) === "join").map(([room]) => room),
    roomState: async room => [
      ...rooms.get(room).state,
      ...[...rooms.get(room).members].map(([userId, membership]) => ({ type: "m.room.member", state_key: userId, content: { membership } })),
    ],
    members: async room => [...rooms.get(room).members].map(([userId, membership]) => ({ userId, membership })),
    invite: async (room, userId) => void rooms.get(room).members.set(userId, "invite"),
    sendText: async (_admin, text) => {
      const [, , command, userId, room] = text.split(" ");
      rooms.get(room).members.set(userId, command === "force-join-room" ? "join" : "leave");
    },
    roomAccountData: async () => ({ login: "login-1" }),
    setUserPowerLevels: async () => undefined,
  };
  const staff = new TeamStaffRegistry(client, new Set());
  const login = { logins: async () => [{ id: "login-1", name: "x", loggedOut: false }] };
  const setup = new TeamRoomSetup(
    client,
    { serverName: server },
    "!admins",
    new ConnectedAccountRegistry(client, server),
    staff,
    new InboxReaderRegistry(client, staff),
    { whatsapp: login, telegram: login },
    { runIn: async () => undefined },
    { userAccountData: async () => undefined, setUserAccountData: async () => undefined },
    () => undefined,
    () => undefined,
    new RespondIoInboxRegistry(client),
    () => [],
    () => new Map(),
  );
  await setup.reconcile();
  const joined = room => [...rooms.get(room).members].filter(([, membership]) => membership === "join").map(([userId]) => userId).sort();
  assert.deepEqual(joined("!wa"), [anna, lcReader, petr, user("whatsapp_1"), waOwner].sort());
  assert.deepEqual(joined("!wa-dm"), [anna, lcReader, petr, respondIo, user("whatsapp_2"), waOwner].sort());
  assert.deepEqual(joined("!tg"), [lcReader, petr, tgOwner].sort());
  assert.deepEqual(joined("!codes"), [tgOwner]);
  assert.deepEqual(joined("!wa-other"), [user("whatsapp_3"), waOwner].sort());
});

test("reconcile lists the numbers of a WhatsApp number's LID contacts in its space", async () => {
  const waOwner = user("account_whatsapp_main");
  const member = userId => ({ type: "m.room.member", state_key: userId, content: { membership: "join" } });
  const states = new Map([
    ["!group", [{ type: "m.room.create", state_key: "", content: {} }, { type: "m.bridge", state_key: "x", content: { channel: { id: "1203@g.us" } } }, member(waOwner), member(user("whatsapp_lid-111"))]],
    ["!dm", [{ type: "m.room.create", state_key: "", content: {} }, { type: "m.bridge", state_key: "x", content: { "com.beeper.room_type": "dm", channel: { id: "222@lid" } } }, member(waOwner), member(user("whatsapp_lid-222"))]],
    ["!space", [{ type: "m.room.create", state_key: "", content: {} }]],
  ]);
  const accountData = {
    "com.cirqle.team_messenger.accounts": { accounts: [{ bridge: "whatsapp", accountName: "main", displayName: "Main" }] },
    "com.cirqle.team_messenger.staff": { staff: [] },
  };
  const sent = [];
  const client = {
    ownAccountData: async type => accountData[type],
    pendingInvites: async () => new Map(),
    joinedRooms: async () => ["!group", "!dm"],
    roomState: async room => states.get(room),
    members: async room => states.get(room).filter(event => event.type === "m.room.member").map(event => ({ userId: event.state_key, membership: "join" })),
    roomAccountData: async () => ({ login: "login-1" }),
    sendState: async (room, type, stateKey, content) => sent.push([room, type, stateKey, content]),
    sendText: async () => undefined,
    invite: async () => undefined,
    userAccountData: async () => undefined,
    displayName: async () => "Main",
  };
  const staff = new TeamStaffRegistry(client, new Set());
  const login = { logins: async () => [{ id: "login-1", name: "+1", loggedOut: false, spaceRoom: "!space" }] };
  const setup = new TeamRoomSetup(
    client,
    { serverName: server },
    "!admins",
    new ConnectedAccountRegistry(client, server),
    staff,
    new InboxReaderRegistry(client, staff),
    { whatsapp: login, telegram: login },
    { runIn: async () => undefined },
    { userAccountData: async () => undefined, setUserAccountData: async () => undefined },
    () => undefined,
    () => undefined,
    new RespondIoInboxRegistry(client),
    () => [],
    () => new Map([["111", "+14695551111"], ["222", "+14695552222"], ["333", "+14695553333"]]),
  );
  await setup.reconcile();
  assert.deepEqual(sent, [
    ["!space", "com.cirqle.team_messenger.contact_phones", "0", { phones: { "111@lid": "+14695551111", "222@lid": "+14695552222" } }],
  ]);
});

function apiCall(method, path, body) {
  const request = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
  request.method = method;
  const response = {
    headersSent: false,
    writeHead(status) {
      this.status = status;
      return this;
    },
    end(text) {
      this.body = JSON.parse(text);
    },
  };
  return { request, response, path };
}

test("Directory reads every inbox's readers and sets them as whole lists", async () => {
  const accountData = {
    "com.cirqle.team_messenger.accounts": {
      accounts: [
        { bridge: "whatsapp", accountName: "main", displayName: "Main #1" },
        { bridge: "telegram", accountName: "tg-447700900123", displayName: "Мария" },
      ],
    },
    "com.cirqle.team_messenger.staff": { staff: [anna, petr] },
  };
  const client = {
    ownAccountData: async type => accountData[type],
    setOwnAccountData: async (type, content) => void (accountData[type] = content),
  };
  const staff = new TeamStaffRegistry(client, new Set());
  let changes = 0;
  const options = {
    serverName: server,
    registry: new ConnectedAccountRegistry(client, server),
    readers: new InboxReaderRegistry(client, staff),
    respondIo: new RespondIoInboxRegistry(client),
    onReadersChanged: () => changes++,
  };
  const call = async (method, path, body) => {
    const exchange = apiCall(method, path, body);
    assert.equal(await handleInboxReaderApi(exchange.request, exchange.response, path, options), true);
    return { status: exchange.response.status, body: exchange.response.body };
  };

  assert.deepEqual(await call("GET", "/api/inboxes"), {
    status: 200,
    body: {
      inboxes: [
        { bridge: "whatsapp", accountName: "main", displayName: "Main #1", readers: ["anna", "petr"], respondIo: false },
        { bridge: "telegram", accountName: "tg-447700900123", displayName: "Мария", readers: ["anna", "petr"], respondIo: false },
      ],
    },
  });

  for (let round = 0; round < 2; round++) {
    assert.deepEqual(await call("PUT", "/api/staff/anna/inboxes", { inboxes: [maria] }), { status: 200, body: { inboxes: [maria] } });
    assert.deepEqual(await call("PUT", `/api/inboxes/${main}/readers`, { readers: ["olga", "petr"] }), {
      status: 200,
      body: { readers: ["olga", "petr"] },
    });
  }
  assert.equal(changes, 4);
  assert.deepEqual(
    (await call("GET", "/api/inboxes")).body.inboxes.map(inbox => inbox.readers),
    [["olga", "petr"], ["anna", "petr"]],
  );

  assert.equal((await call("PUT", "/api/inboxes/telegram/nobody/readers", { readers: [] })).status, 404);
  assert.equal((await call("PUT", "/api/staff/anna/inboxes", { inboxes: ["whatsapp/nobody"] })).status, 404);
  assert.equal((await call("PUT", "/api/staff/account_telegram_x/inboxes", { inboxes: [] })).status, 404);
  assert.equal((await call("PUT", `/api/inboxes/${main}/readers`, { readers: ["Anna"] })).status, 400);
  assert.equal(changes, 4);

  // Respond.io is switched per WhatsApp inbox, off until Directory turns it on.
  assert.deepEqual(await call("PUT", `/api/inboxes/${main}/respond-io`, { enabled: true }), { status: 200, body: { enabled: true } });
  assert.deepEqual(await call("PUT", `/api/inboxes/${main}/respond-io`, { enabled: true }), { status: 200, body: { enabled: true } });
  assert.deepEqual((await call("GET", "/api/inboxes")).body.inboxes.map(inbox => inbox.respondIo), [true, false]);
  assert.deepEqual(await call("PUT", `/api/inboxes/${main}/respond-io`, { enabled: false }), { status: 200, body: { enabled: false } });
  assert.equal(changes, 7);
  assert.equal((await call("PUT", `/api/inboxes/${main}/respond-io`, { enabled: "yes" })).status, 400);
  assert.equal((await call("PUT", "/api/inboxes/whatsapp/nobody/respond-io", { enabled: true })).status, 404);
  assert.equal((await call("PUT", `/api/inboxes/${maria}/respond-io`, { enabled: true })).status, 404);

  const other = apiCall("GET", "/api/accounts");
  assert.equal(await handleInboxReaderApi(other.request, other.response, "/api/accounts", options), false);
});

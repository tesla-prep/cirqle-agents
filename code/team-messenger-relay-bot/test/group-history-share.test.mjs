import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";

import { BridgeProvisioningClient } from "../dist/account-connection/bridge-provisioning-client.js";
import { handleClientApi } from "../dist/element-chats/client-api-proxy.js";
import { ElementChats } from "../dist/element-chats/element-chats.js";
import { MatrixAppserviceClient } from "../dist/matrix-client.js";
import { accountOwnerId, bridgeFor } from "../dist/matrix-ids.js";

const serverName = "messenger.test";
const staffMember = `@anna:${serverName}`;
const recipient = `@whatsapp_lid-123:${serverName}`;
const allowed = accountOwnerId("whatsapp", "main", serverName);
const other = accountOwnerId("whatsapp", "other", serverName);
const whatsapp = bridgeFor("whatsapp", serverName);
const homeserverUrl = "http://homeserver.test";
const route = "/_matrix/client/unstable/com.cirqle/share_group_history";
const bridgePath = "/_matrix/provision/v3/cirqle/share_group_history";
const validRequest = { room_id: "!group", user_id: recipient, joined_at: 1797840000123 };

function groupState({
  bridgeSender = whatsapp.botId, chatId = "120363000000000001@g.us",
  roomType, staffMembership = "join", recipientMembership = "join", ownerMembership = "join",
  levels = { users: { [other]: 50 } },
} = {}) {
  const member = (user, membership) => ({ type: "m.room.member", state_key: user, content: { membership } });
  return [
    { type: "m.room.create", state_key: "", content: { type: roomType } },
    ...(bridgeSender ? [{ type: "m.bridge", sender: bridgeSender, content: { channel: { id: chatId } } }] : []),
    { type: "m.room.power_levels", state_key: "", content: levels },
    member(allowed, ownerMembership),
    member(other, "join"),
    member(staffMember, staffMembership),
    member(recipient, recipientMembership),
  ];
}

function relay(t) {
  const calls = [];
  const scenario = {
    state: groupState(),
    staff: [staffMember],
    readers: [staffMember],
    logins: [{ id: "14695550000" }],
    answer: () => Response.json({ sent: true }),
  };
  const bridge = new BridgeProvisioningClient("http://bridge.test", "bridge-token");
  const chats = new ElementChats({
    client: new MatrixAppserviceClient(homeserverUrl, "relay-token", `@relay-bot:${serverName}`),
    serverName,
    registry: { list: async () => [
      { bridge: whatsapp, accountName: "main", ownerId: allowed },
      { bridge: whatsapp, accountName: "other", ownerId: other },
    ] },
    staff: { list: async () => scenario.staff },
    readers: { readers: async () => new Map([["whatsapp/main", scenario.readers], ["whatsapp/other", []]]) },
    provisioning: { whatsapp: bridge },
  });
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input);
    calls.push({ url, ...init });
    switch (url.pathname) {
      case "/_matrix/client/v3/account/whoami":
        return init.headers.Authorization === "Bearer anna-token"
          ? Response.json({ user_id: staffMember })
          : Response.json({}, { status: 401 });
      case "/_matrix/client/v3/rooms/!group/state":
        return Response.json(scenario.state);
      case "/_matrix/provision/v3/whoami":
        return Response.json({ logins: scenario.logins });
      case bridgePath:
        return scenario.answer();
      default:
        assert.fail(`Unexpected fetch: ${url}`);
    }
  });
  return {
    calls,
    scenario,
    async post(body = validRequest, auth = "Bearer anna-token", query = "") {
      const request = Object.assign(Readable.from([Buffer.from(typeof body === "string" ? body : JSON.stringify(body))]), {
        url: `${route}${query}`, method: "POST", headers: auth ? { authorization: auth } : {},
      });
      const result = {};
      await handleClientApi(request, {
        writeHead(status) { result.status = status; return this; },
        end(text) { result.body = JSON.parse(text); },
      }, { homeserverUrl, chats });
      return result;
    },
  };
}

test("a writer sends as their connected number, not the other number or requested query identity", async t => {
  const { post, calls } = relay(t);
  const query = `?user_id=${encodeURIComponent(other)}&login_id=other`;
  assert.deepEqual(await post(validRequest, undefined, query), { status: 200, body: { sent: true } });
  assert.deepEqual(calls.map(({ url }) => url.pathname), [
    "/_matrix/client/v3/account/whoami", "/_matrix/client/v3/rooms/!group/state", "/_matrix/provision/v3/whoami", bridgePath,
  ]);
  assert.equal(calls[0].url.search, "");
  const bridge = calls.at(-1);
  assert.equal(bridge.method, "POST");
  assert.deepEqual(Object.fromEntries(bridge.url.searchParams), { user_id: allowed, login_id: "14695550000" });
  assert.deepEqual(JSON.parse(bridge.body), { room_id: "!group", participant: recipient, joined_at: validRequest.joined_at });
});

test("missing or invalid auth and malformed or account-selecting input never reach room lookup", async t => {
  const { post, calls } = relay(t);
  assert.equal((await post(validRequest, null)).body.errcode, "M_MISSING_TOKEN");
  assert.equal(calls.length, 0);
  assert.equal((await post(validRequest, "Bearer invalid")).body.errcode, "M_UNKNOWN_TOKEN");
  for (const input of ["{", "", {}, { ...validRequest, joined_at: 1.5 }, { ...validRequest, joined_at: "123" },
    { ...validRequest, joined_at: Number.MAX_SAFE_INTEGER + 1 }, { ...validRequest, user_id: "@bad" },
    { ...validRequest, room_id: "group" }, { ...validRequest, login_id: "other" }]) {
    assert.equal((await post(input)).status, 400, JSON.stringify(input));
  }
  assert.ok(calls.every(({ url }) => url.pathname === "/_matrix/client/v3/account/whoami"));
});

test("refuses non-WhatsApp rooms and non-members or people without room write or number access", async t => {
  const { post, scenario, calls } = relay(t);
  for (const [label, overrides, status] of [
    ["ordinary Matrix room", { bridgeSender: null }, 400],
    ["Matrix user claiming bridge state", { bridgeSender: staffMember }, 400],
    ["Telegram bridge", { bridgeSender: `@telegrambot:${serverName}` }, 400],
    ["WhatsApp direct chat", { chatId: "14695550000@s.whatsapp.net" }, 400],
    ["WhatsApp channel", { chatId: "123@newsletter" }, 400],
    ["WhatsApp community space", { roomType: "m.space" }, 400],
    ["staff not joined", { staffMembership: "invite" }, 403],
    ["staff below message power", { levels: { events: { "m.room.message": 50 } } }, 403],
    ["staff below default event power", { levels: { events_default: 50 } }, 403],
    ["recipient left", { recipientMembership: "leave" }, 400],
    ["only inaccessible number joined", { ownerMembership: "leave" }, 403],
  ]) {
    scenario.state = groupState(overrides);
    assert.equal((await post()).status, status, label);
  }
  scenario.state = groupState();
  for (const user_id of [staffMember, other, "@whatsapp_lid-123:other.test", `@whatsapp_lid-456:${serverName}`]) {
    assert.equal((await post({ ...validRequest, user_id })).status, 400, user_id);
  }
  scenario.staff = [];
  assert.equal((await post()).status, 403, "not staff");
  scenario.staff = [staffMember];
  scenario.readers = [];
  assert.equal((await post()).status, 403, "no number access");
  scenario.readers = [staffMember];
  scenario.logins = [{ id: "14695550000", state: { state_event: "BAD_CREDENTIALS" } }];
  assert.equal((await post()).status, 403, "number logged out");
  assert.ok(calls.every(({ url }) => url.pathname !== bridgePath));
});

test("the bridge decides eligibility and its actual error statuses are returned without retrying", async t => {
  const { post, scenario, calls } = relay(t);
  const refused = "The join is no longer eligible.";
  const statuses = [400, 403, 404, 409, 429, 500, 502, 504];
  for (const status of statuses) {
    scenario.answer = () => Response.json({ error: refused }, { status });
    const result = await post();
    assert.equal(result.status, status);
    assert.equal(result.body.error, refused);
  }
  scenario.answer = () => new Response("Not found", { status: 404 });
  assert.equal((await post()).status, 404);
  scenario.answer = () => Response.json({ sent: false });
  assert.equal((await post()).status, 500);
  assert.equal(calls.filter(({ url }) => url.pathname === bridgePath).length, statuses.length + 2);
});

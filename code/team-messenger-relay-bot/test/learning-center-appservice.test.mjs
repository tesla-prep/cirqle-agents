import assert from "node:assert/strict";
import test from "node:test";

import { learningCenterReaderId, learningCenterRegistration } from "../dist/learning-center-appservice.js";

const server = "matrix.example.com";
const tokens = { serverName: server, appserviceToken: "a".repeat(64), homeserverToken: "h".repeat(64) };

test("the namespace names each staff member exactly, never a server admin or another server", () => {
  const yaml = learningCenterRegistration({
    ...tokens,
    staff: [`@ivan.petrov:${server}`, `@admin:${server}`, `@anna-m:${server}`, "@visitor:other.server"],
    serverAdmins: new Set([`@admin:${server}`, `@relay-bot:${server}`]),
  });
  assert.equal(
    yaml,
    [
      "id: learning-center",
      "url: null",
      `as_token: ${"a".repeat(64)}`,
      `hs_token: ${"h".repeat(64)}`,
      "sender_localpart: learning-center",
      "rate_limited: false",
      "namespaces:",
      "  users:",
      "    - exclusive: false",
      "      regex: '(?-i)^@ivan\\.petrov:matrix\\.example\\.com$'",
      "    - exclusive: false",
      "      regex: '(?-i)^@anna\\-m:matrix\\.example\\.com$'",
      "",
    ].join("\n"),
  );
});

test("with no staff the appservice can act as nobody but its own reader", () => {
  const yaml = learningCenterRegistration({ ...tokens, staff: [], serverAdmins: new Set() });
  assert.match(yaml, /\n {2}users: \[\]\n$/);
  assert.equal(learningCenterReaderId(server), `@learning-center:${server}`);
});

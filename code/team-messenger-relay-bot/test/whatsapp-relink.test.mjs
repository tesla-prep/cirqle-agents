import assert from "node:assert/strict";
import test from "node:test";

import { readConnectionToken } from "../dist/account-connection/connection-link.js";
import { codeDue, createRelinkToken, readRelinkToken, relinkBackoffMs, relinkDue } from "../dist/whatsapp-relink.js";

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

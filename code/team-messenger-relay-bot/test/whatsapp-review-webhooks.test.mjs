import assert from "node:assert/strict";
import test from "node:test";

import { startConnectionServer } from "../dist/account-connection/connection-server.js";
import { createRelinkToken } from "../dist/whatsapp-relink.js";
import { WhatsAppReviewWebhooks, reviewWebhookUrl } from "../dist/whatsapp-review-webhooks.js";

const secret = "s".repeat(40);
const hook = "https://trigger.macrodroid.com/c306bcd7-5f78-4895-bee4-69600af77d4d/request-review";
const owner = "@account_whatsapp_wa-e7d32330:messenger.localhost";

test("only a MacroDroid Webhook trigger address is taken, as https", () => {
  assert.equal(reviewWebhookUrl(` ${hook}\n`), hook);
  assert.equal(reviewWebhookUrl(hook.replace("https:", "http:")), hook);
  for (const other of [
    "https://example.com/c306bcd7/request-review",
    "https://trigger.macrodroid.com.example.com/c306bcd7/request-review",
    "https://user:pass@trigger.macrodroid.com/c306bcd7/request-review",
    "https://trigger.macrodroid.com/c306bcd7",
    "https://trigger.macrodroid.com/c306bcd7/request-review/more",
    "ftp://trigger.macrodroid.com/c306bcd7/request-review",
    "not a url",
  ]) {
    assert.equal(reviewWebhookUrl(other), undefined, other);
  }
});

test("pressing calls the registered webhook and says whether MacroDroid took it", async t => {
  const accountData = new Map();
  const client = {
    ownAccountData: async type => structuredClone(accountData.get(type)),
    setOwnAccountData: async (type, content) => void accountData.set(type, structuredClone(content)),
  };
  const fetched = [];
  let status = 200;
  t.mock.method(globalThis, "fetch", async url => {
    fetched.push(String(url));
    return new Response("", { status });
  });
  const webhooks = new WhatsAppReviewWebhooks(client);
  assert.equal(await webhooks.press(owner), false);
  await webhooks.set(owner, hook);
  assert.equal(await new WhatsAppReviewWebhooks(client).press(owner), true);
  status = 503;
  assert.equal(await webhooks.press(owner), false);
  assert.deepEqual(fetched, [hook, hook]);
  await webhooks.forget(owner);
  assert.deepEqual(accountData.get("com.cirqle.team_messenger.whatsapp_review_webhooks"), { owners: {} });
});

test("the phone registers its webhook and reports the ban lifted on its own signed address", async t => {
  const stored = [];
  const released = [];
  const server = startConnectionServer({
    host: "127.0.0.1",
    port: 0,
    serverName: "messenger.localhost",
    connectionSecret: secret,
    relink: { pendingCode: () => undefined, releaseBan: async who => (released.push(who), true) },
    reviewWebhooks: { set: async (who, url) => void stored.push([who, url]) },
    telegramNumbers: {},
  });
  t.after(() => server.close());
  await new Promise(resolve => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}/relink/`;
  const token = createRelinkToken("wa-e7d32330", secret);
  const post = (path, body) => fetch(base + path, { method: "POST", body });

  const registered = await post(`${token}/review-webhook`, hook);
  assert.equal(registered.status, 200);
  assert.equal(await registered.text(), "ok");
  assert.deepEqual(stored, [[owner, hook]]);

  assert.equal((await post(`${token}/review-webhook`, "https://example.com/a/b")).status, 400);
  assert.equal((await post(`${createRelinkToken("wa-e7d32330", "x".repeat(40))}/review-webhook`, hook)).status, 404);
  assert.equal((await post(`${createRelinkToken("wa-e7d32330", "x".repeat(40))}/unbanned`)).status, 404);
  assert.equal(stored.length, 1);

  const unbanned = await post(`${token}/unbanned`);
  assert.equal(await unbanned.text(), "ok");
  assert.deepEqual(released, [owner]);
  assert.equal((await fetch(`${base}${token}/unbanned`)).status, 404);
});

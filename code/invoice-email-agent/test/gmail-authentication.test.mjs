import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createGmailAuthentication } from "../dist/gmail-authentication.js";

test("Workspace Gmail binds delegated tokens to the mailbox and only the two Gmail scopes", t => {
  const directory = mkdtempSync(join(tmpdir(), "jeff-gmail-auth-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "account.json");
  const email = "jeff@example-project.iam.gserviceaccount.com";
  writeFileSync(path, JSON.stringify({ type: "service_account", client_email: email, private_key: "test-secret-never-log", project_id: "example-project" }));
  const configuration = {
    mailboxAddress: "invoices@example.com",
    intake: { mode: "push", topic: "projects/example-project/topics/mailbox" },
    authentication: { mode: "workspace", serviceAccountEmail: email, serviceAccountJsonPath: path, sendScope: "gmail.send" },
  };
  const auth = createGmailAuthentication(configuration);
  assert.equal(auth.subject, "invoices@example.com");
  assert.equal(auth.email, email);
  assert.deepEqual(auth.scopes, ["https://www.googleapis.com/auth/gmail.readonly", "https://www.googleapis.com/auth/gmail.send"]);
  const compose = createGmailAuthentication({ ...configuration, authentication: { ...configuration.authentication, sendScope: "gmail.compose" } });
  assert.deepEqual(compose.scopes, ["https://www.googleapis.com/auth/gmail.readonly", "https://www.googleapis.com/auth/gmail.compose"]);
  const polling = createGmailAuthentication({ ...configuration, intake: { mode: "poll" } });
  assert.equal(polling.subject, "invoices@example.com");
  for (const invalid of [
    { ...configuration, intake: { mode: "push", topic: "projects/wrong-project/topics/mailbox" } },
    { ...configuration, authentication: { ...configuration.authentication, serviceAccountEmail: "other@example-project.iam.gserviceaccount.com" } },
  ]) assert.throws(() => createGmailAuthentication(invalid), { message: "Gmail authentication configuration is unavailable." });
  writeFileSync(path, "invalid-json-with-test-secret");
  assert.throws(() => createGmailAuthentication(configuration), { message: "Gmail authentication configuration is unavailable." });
});

test("personal OAuth remains supported without reading a service account file", () => {
  const auth = createGmailAuthentication({ authentication: { mode: "oauth", clientId: "client", clientSecret: "secret", refreshToken: "refresh" } });
  assert.equal(auth.credentials.refresh_token, "refresh");
});

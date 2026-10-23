import assert from "node:assert/strict";
import test from "node:test";

import { listsNumberUsers, numberUsers } from "../dist/account-number-users.js";

const server = "messenger.test";

test("a WhatsApp number is its phone-number ghost and each of its LID ghosts", () => {
  assert.deepEqual(numberUsers("whatsapp", "13026180314", ["13035913650214"], server), [
    `@whatsapp_13026180314:${server}`,
    `@whatsapp_lid-13035913650214:${server}`,
  ]);
});

test("a Telegram account is its user's ghost", () => {
  assert.deepEqual(numberUsers("telegram", "8759317930", [], server), [`@telegram_8759317930:${server}`]);
});

test("the space is written again only when its list differs", () => {
  const users = numberUsers("whatsapp", "13026180314", ["13035913650214"], server);
  assert.equal(listsNumberUsers({ user_ids: [...users].reverse() }, users), true);
  assert.equal(listsNumberUsers({ user_ids: [users[0]] }, users), false);
  assert.equal(listsNumberUsers({ user_ids: [...users, `@whatsapp_lid-1:${server}`] }, users), false);
  assert.equal(listsNumberUsers(undefined, users), false);
  assert.equal(listsNumberUsers({ user_ids: "nope" }, users), false);
});

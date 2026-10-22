import assert from "node:assert/strict";
import test from "node:test";

import { numberForNewChat } from "../dist/respond-io-chats.js";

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
});

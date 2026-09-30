import assert from "node:assert/strict";
import test from "node:test";

import { PaymentDraftToolError } from "../dist/payment-draft-domain.js";
import {
  applySavedRecipient,
  distinctSavedRecipients,
  mercurySavedRecipients,
  revolutSavedRecipients,
  savedRecipientView,
  wiseSavedRecipients,
} from "../dist/payment-providers/saved-recipients.js";

const invoice = {
  supplierName: "Foshan Yunyue Stone Co., Ltd.",
  supplierAddress: null,
  supplierTaxId: null,
  supplierRegistrationId: null,
  paymentRecipientName: "Foshan Yunyue Stone Co., Ltd.",
  paymentRecipientFirstName: null,
  paymentRecipientLastName: null,
  paymentRecipientEmail: null,
  paymentRecipientAccountType: null,
  paymentRecipientAddressLine1: null,
  paymentRecipientAddressCity: null,
  paymentRecipientAddressState: null,
  paymentRecipientAddressPostCode: null,
  paymentRecipientAddressCountry: null,
  invoiceNumber: "20260926",
  invoiceDate: "2026-09-26",
  amount: "360.00",
  currency: "USD",
  dueDate: null,
  paymentReference: "20260926",
  paymentPurpose: null,
  iban: null,
  bicSwift: null,
  accountNumber: null,
  routingCode: null,
  bankName: null,
  bankCountry: null,
};

const saved = revolutSavedRecipients([
  {
    id: "yunyue",
    name: "Foshan Yunyue Stone Co., Ltd",
    profile_type: "business",
    state: "created",
    accounts: [
      { id: "usd", currency: "USD", account_no: "0123 4567 8901", bic: "HSBCHKHHHKH", bank_country: "HK" },
      { id: "sgd", currency: "SGD", account_no: "999999" },
    ],
  },
  {
    id: "fourdev",
    name: "Fourdev Software Limited",
    profile_type: "business",
    accounts: [{ id: "usd", currency: "USD", iban: "GB82WEST12345698765432", bic: "WESTGB22" }],
  },
], "USD");

function mismatch(error) {
  assert.ok(error instanceof PaymentDraftToolError);
  assert.equal(error.code, "saved_recipient_account_mismatch");
  return true;
}

test("Revolut saved recipients keep one entry per payment method in the invoice currency", () => {
  assert.deepEqual(saved.map((recipient) => recipient.savedRecipientId), [
    "revolut:yunyue:usd",
    "revolut:fourdev:usd",
  ]);
  assert.equal(saved[0].accountNumber, "012345678901");
  assert.equal(saved[0].bankCountry, "HK");
  assert.equal(saved[0].recipientType, "business");
});

test("the model sees the payee and the account ending, never the full account", () => {
  const view = savedRecipientView(saved[0]);

  assert.deepEqual(view, {
    savedRecipientId: "revolut:yunyue:usd",
    name: "Foshan Yunyue Stone Co., Ltd",
    recipientType: "business",
    currency: "USD",
    bankCountry: "HK",
    paymentRail: null,
    accountLast4: "8901",
  });
  assert.doesNotMatch(JSON.stringify(view), /012345678901/);
});

test("Mercury saved international accounts are read from iban", () => {
  const [account, iban] = mercurySavedRecipients([
    {
      id: "pt-general",
      name: "PT General Point Solutions",
      status: "active",
      emails: [],
      raw: {
        isBusiness: true,
        internationalWireRoutingInfo: {
          iban: "1234567890123",
          swiftCode: "BNINIDJA",
          bankDetails: { bankCountry: "ID" },
        },
      },
    },
    {
      id: "fourdev",
      name: "Fourdev Software Limited",
      status: "active",
      emails: [],
      raw: { internationalWireRoutingInfo: { iban: "GB82 WEST 1234 5698 7654 32", swiftCode: "WESTGB22" } },
    },
  ]);

  assert.deepEqual(
    [account.accountNumber, account.iban, account.bankCountry, account.paymentRail, account.recipientType],
    ["1234567890123", null, "ID", "internationalWire", "business"],
  );
  assert.deepEqual([iban.accountNumber, iban.iban], [null, "GB82WEST12345698765432"]);
});

test("Wise saved recipients expose their account details and legal type", () => {
  const [recipient] = wiseSavedRecipients([{
    id: "bsr",
    name: "BSR Technology Inc",
    active: true,
    raw: { legalEntityType: "BUSINESS", country: "US", type: "aba", details: { accountNumber: "123456", abartn: "021000021" } },
  }], "USD");

  assert.deepEqual(
    [recipient.savedRecipientId, recipient.accountNumber, recipient.routingCode, recipient.recipientType, recipient.paymentRail],
    ["wise:bsr", "123456", "021000021", "business", "aba"],
  );
});

test("the same account saved twice is offered once", () => {
  const account = { currency: "USD", account_no: "1234561739", routing_number: "021000021", route: "ach" };
  const duplicates = revolutSavedRecipients([
    { id: "bsr-1", name: "BSR Technology Inc", profile_type: "business", accounts: [{ id: "m1", ...account }] },
    { id: "bsr-2", name: "BSR Technology Inc.", profile_type: "business", accounts: [{ id: "m2", ...account }] },
    { id: "other", name: "BSR Technology Inc", profile_type: "business", accounts: [{ id: "m3", ...account, account_no: "999" }] },
  ], "USD");

  assert.deepEqual(
    distinctSavedRecipients(duplicates).map((recipient) => recipient.savedRecipientId),
    ["revolut:bsr-1:m1", "revolut:other:m3"],
  );
});

test("a chosen saved recipient is paid on its saved account when the invoice has no bank details", () => {
  const applied = applySavedRecipient({
    provider: "revolut",
    invoice,
    saved,
    savedRecipientId: "revolut:yunyue:usd",
  });

  assert.deepEqual(
    {
      name: applied.invoice.paymentRecipientName,
      accountNumber: applied.invoice.accountNumber,
      bicSwift: applied.invoice.bicSwift,
      bankCountry: applied.invoice.bankCountry,
    },
    {
      name: "Foshan Yunyue Stone Co., Ltd",
      accountNumber: "012345678901",
      bicSwift: "HSBCHKHHHKH",
      bankCountry: "HK",
    },
  );
  assert.deepEqual(applied.savedRecipient, { providerRecipientId: "yunyue", providerMethodId: "usd" });
  assert.equal(applied.recipientType, "business");
  assert.deepEqual(applied.recipient, {
    invoiceRecipientName: "Foshan Yunyue Stone Co., Ltd.",
    savedRecipientName: "Foshan Yunyue Stone Co., Ltd",
    accountLast4: "8901",
    newRecipient: false,
  });
});

test("a chosen saved recipient is refused when the invoice names another account", () => {
  assert.throws(() => applySavedRecipient({
    provider: "revolut",
    invoice: { ...invoice, accountNumber: "5555 6666 7777" },
    saved,
    savedRecipientId: "revolut:yunyue:usd",
  }), (error) => {
    mismatch(error);
    assert.match(error.safeMessage, /ending 7777/);
    assert.match(error.safeMessage, /ending 8901/);
    return true;
  });
});

test("a confirmed new account is paid instead of the chosen saved account", () => {
  const changed = { ...invoice, accountNumber: "5555 6666 7777", bicSwift: "HSBCHKHHHKH", bankCountry: "HK" };
  const applied = applySavedRecipient({
    provider: "revolut",
    invoice: changed,
    saved,
    savedRecipientId: "revolut:yunyue:usd",
    confirmNewRecipient: true,
  });

  assert.equal(applied.invoice, changed);
  assert.equal(applied.savedRecipient, undefined);
  assert.equal(applied.recipient.newRecipient, true);
  assert.equal(applied.recipient.accountLast4, "7777");
});

test("an unknown savedRecipientId is refused", () => {
  assert.throws(() => applySavedRecipient({
    provider: "revolut",
    invoice,
    saved,
    savedRecipientId: "revolut:someone-else:usd",
  }), (error) => error instanceof PaymentDraftToolError && error.code === "saved_recipient_not_found");
});

test("an invoice account saved under another name pays that saved recipient", () => {
  const applied = applySavedRecipient({
    provider: "revolut",
    invoice: { ...invoice, paymentRecipientName: "Yunyue Stone", accountNumber: "0123-4567-8901" },
    saved,
  });

  assert.equal(applied.invoice.paymentRecipientName, "Foshan Yunyue Stone Co., Ltd");
  assert.deepEqual(applied.savedRecipient, { providerRecipientId: "yunyue", providerMethodId: "usd" });
  assert.equal(applied.recipient.newRecipient, false);
});

test("new bank details for a saved payee need explicit confirmation", () => {
  const changed = { ...invoice, accountNumber: "5555 6666 7777", bicSwift: "HSBCHKHHHKH", bankCountry: "HK" };

  assert.throws(() => applySavedRecipient({ provider: "revolut", invoice: changed, saved }), mismatch);

  const confirmed = applySavedRecipient({ provider: "revolut", invoice: changed, saved, confirmNewRecipient: true });
  assert.equal(confirmed.invoice, changed);
  assert.equal(confirmed.savedRecipient, undefined);
  assert.deepEqual(confirmed.recipient, {
    invoiceRecipientName: "Foshan Yunyue Stone Co., Ltd.",
    savedRecipientName: null,
    accountLast4: "7777",
    newRecipient: true,
  });
});

test("a similarly named company is a new recipient, not the saved one", () => {
  const applied = applySavedRecipient({
    provider: "revolut",
    invoice: {
      ...invoice,
      paymentRecipientName: "Fourdev Asia Pte Ltd",
      accountNumber: "0721 5566 7788",
      bicSwift: "DBSSSGSG",
      bankCountry: "SG",
    },
    saved,
  });

  assert.equal(applied.savedRecipient, undefined);
  assert.equal(applied.recipient.newRecipient, true);
});

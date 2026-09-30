import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  buildCounterpartyRequest,
  chooseExactCounterparty,
  findExactCounterparties,
  selectCounterpartyRail,
} from "../dist/payment-providers/revolut/counterparty-resolution.js";
import {
  revolutProviderErrorDetails,
} from "../dist/payment-providers/revolut/client.js";
import {
  buildMercuryApprovalRequest,
  buildMercuryRecipientRequest,
  canReclaimMercuryRecipientCreation,
  recipientMatches as mercuryRecipientMatches,
} from "../dist/payment-providers/mercury/workflow.js";
import {
  validateInvoice,
} from "../dist/payment-providers/shared/invoice-payment-data.js";
import {
  buildRecipientRequest as buildWiseRecipientRequest,
  buildTransferDetails as buildWiseTransferDetails,
  recipientMatches as wiseRecipientMatches,
} from "../dist/payment-providers/wise/workflow.js";
import {
  prepareRecipientRequest,
} from "../dist/payment-providers/wise/requirements.js";

async function fixture(name) {
  return JSON.parse(await readFile(new URL(`fixtures/${name}`, import.meta.url), "utf8"));
}

const baseInvoice = {
  supplierName: "Acme Services Ltd",
  supplierAddress: null,
  supplierTaxId: null,
  supplierRegistrationId: null,
  paymentRecipientName: "Acme Services Ltd",
  paymentRecipientFirstName: null,
  paymentRecipientLastName: null,
  paymentRecipientEmail: "billing@example.com",
  paymentRecipientAccountType: "CHECKING",
  paymentRecipientAddressLine1: "100 Main Street",
  paymentRecipientAddressCity: "New York",
  paymentRecipientAddressState: "NY",
  paymentRecipientAddressPostCode: "10001",
  paymentRecipientAddressCountry: "US",
  invoiceNumber: "INV-2026-100",
  invoiceDate: "2026-08-29",
  amount: "125.00",
  currency: "USD",
  dueDate: null,
  paymentReference: "INV-2026-100",
  paymentPurpose: "Professional services",
  iban: null,
  bicSwift: null,
  accountNumber: "1234567890",
  routingCode: "021000021",
  bankName: "Example Bank",
  bankCountry: "US",
};

function revolutFields(rows) {
  return rows.map((field) => ({
    ...field,
    ...(field.regex ? { regex: field.regex.pattern } : {}),
  }));
}

test("official Revolut Unicode regex stays provider-owned", async () => {
  const contract = await fixture("revolut-counterparty-fields.json");
  const invoice = validateInvoice({
    ...baseInvoice,
    paymentRecipientName: "José D'Arcy",
    paymentRecipientFirstName: "José",
    paymentRecipientLastName: "D'Arcy",
    paymentRecipientAddressCity: "London",
    paymentRecipientAddressState: null,
    paymentRecipientAddressPostCode: "SW1A 2AA",
    paymentRecipientAddressCountry: "GB",
    accountNumber: "12345678",
    routingCode: "223344",
    bankCountry: "GB",
    currency: "GBP",
  });

  const request = buildCounterpartyRequest(
    revolutFields(contract.personalGb.fields),
    invoice,
    "personal",
  );

  assert.deepEqual(request.individual_name, {
    first_name: "José",
    last_name: "D'Arcy",
  });
  assert.equal(request.account_no, "12345678");
  assert.equal(request.sort_code, "223344");
});

test("official Revolut route options require an explicit rail", async () => {
  const contract = await fixture("revolut-counterparty-fields.json");
  const fields = revolutFields(contract.businessUs.fields);
  const route = fields.find((field) => field.name === "route");

  assert.throws(
    () => selectCounterpartyRail(route, null, {}),
    (error) => {
      assert.deepEqual(error.details, {
        missingFields: ["route"],
        availableOptions: { route: ["ach", "fedwire"] },
      });
      return true;
    },
  );
  assert.equal(selectCounterpartyRail(route, "fedwire", {}), "fedwire");
});

test("Revolut preserves an unknown provider field name after bank validation", () => {
  assert.deepEqual(revolutProviderErrorDetails(JSON.stringify({
    errors: [{
      message: "The tax identifier is invalid",
      field: "tax_id",
    }],
  })), {
    message: "The tax identifier is invalid",
    invalidFields: ["tax_id"],
  });
});

test("Wise recipient requirements round-trip private dynamic fields", async () => {
  const contract = await fixture("wise-recipient-requirements.json");
  const invoice = validateInvoice({
    ...baseInvoice,
    paymentRecipientName: "Rochelle Miranda",
    bicSwift: "CHASUS33",
  });
  const prepared = prepareRecipientRequest(
    contract.requirements,
    "123",
    invoice,
    "personal",
    { "details.dateOfBirth": "1986-04-12" },
    "swift_code",
  );

  const request = buildWiseRecipientRequest(
    contract.requirements,
    "123",
    invoice,
    "personal",
    { "details.dateOfBirth": "1986-04-12" },
    "swift_code",
  );

  assert.equal(request.type, "swift_code");
  assert.equal(request.details.legalType, "PRIVATE");
  assert.equal(request.details.dateOfBirth, "1986-04-12");
  assert.equal(request.details.swiftCode, "CHASUS33");
  assert.equal(request.details.PRIVATE, undefined);
  assert.deepEqual(prepared.refreshValues, ["address.country=US"]);
});

test("Wise transfer requirements round-trip provider fields", async () => {
  const contract = await fixture("wise-transfer-requirements.json");

  assert.deepEqual(
    buildWiseTransferDetails(
      contract.requirements,
      "INV-2026-100",
      {
        "details.sourceOfFunds": "verification.source.of.funds.business",
        "details.transferPurpose": "verification.transfers.purpose.pay.bills",
      },
    ),
    {
      reference: "INV-2026-100",
      sourceOfFunds: "verification.source.of.funds.business",
      transferPurpose: "verification.transfers.purpose.pay.bills",
    },
  );
});

test("Mercury requests match the official account-type and purpose enums", async () => {
  const contract = await fixture("mercury-openapi-contract.json");
  const invoice = validateInvoice(baseInvoice);
  const recipient = buildMercuryRecipientRequest(invoice, "personal", "ach");
  const approval = buildMercuryApprovalRequest(
    invoice,
    "6fbeb6e8-5f2d-4e1e-a4ce-7e51e9562522",
    "invoice-agent-100",
    "domesticWire",
  );
  const schemas = contract.components.schemas;

  assert.ok(schemas.ElectronicAccountType.enum.includes(
    recipient.electronicRoutingInfo.electronicAccountType,
  ));
  assert.equal(recipient.electronicRoutingInfo.electronicAccountType, "personalChecking");
  assert.ok(schemas.RequestSendMoneyPaymentMethod.enum.includes(approval.paymentMethod));
  assert.ok(schemas.SimplePurpose.properties.category.enum.includes(
    approval.purpose.simple.category,
  ));
  assert.equal(approval.purpose.simple.category, "vendor");
});

test("BIC participates in recipient matching for every bank", async () => {
  const invoice = validateInvoice({
    ...baseInvoice,
    paymentRecipientName: "International Vendor Ltd",
    bicSwift: "CHASHKHH",
    routingCode: null,
    bankCountry: "HK",
  });
  const wrongBic = "BOFAUS3N";
  const revolutMatches = await findExactCounterparties({
    async listCounterparties() {
      return [{
        id: "revolut-recipient",
        name: invoice.recipientName,
        profile_type: "business",
        accounts: [{
          id: "revolut-method",
          currency: "USD",
          account_no: invoice.accountNumber,
          bic: wrongBic,
        }],
      }];
    },
  }, invoice, "business");
  const wiseRecipient = {
    id: "wise-recipient",
    name: invoice.recipientName,
    active: true,
    raw: {
      type: "swift_code",
      details: { accountNumber: invoice.accountNumber, swiftCode: wrongBic },
    },
  };
  const mercuryRecipient = {
    id: "mercury-recipient",
    name: invoice.recipientName,
    status: "active",
    emails: [],
    raw: {
      internationalWireRoutingInfo: {
        accountNumber: invoice.accountNumber,
        swiftCode: wrongBic,
      },
    },
  };

  assert.deepEqual(revolutMatches, []);
  assert.equal(wiseRecipientMatches(wiseRecipient, invoice), false);
  assert.equal(
    mercuryRecipientMatches(mercuryRecipient, invoice, "internationalWire", "business"),
    false,
  );
});

test("Revolut finds a saved counterparty whose name differs only in punctuation", async () => {
  const invoice = validateInvoice({
    ...baseInvoice,
    paymentRecipientName: "Foshan Yunyue Stone Co., Ltd.",
    bicSwift: "CHASHKHH",
    routingCode: null,
    bankCountry: "HK",
  });
  const lookups = [];
  const saved = {
    id: "revolut-recipient",
    name: "Foshan Yunyue Stone Co., Ltd",
    profile_type: "business",
    accounts: [{
      id: "revolut-method",
      currency: "USD",
      account_no: invoice.accountNumber,
      bic: "CHASHKHH",
    }],
  };
  const matches = await findExactCounterparties({
    async listCounterparties(filters) {
      lookups.push(filters);
      return filters.name ? [] : [saved];
    },
  }, invoice, "business");

  assert.deepEqual(matches.map(({ counterparty }) => counterparty.id), ["revolut-recipient"]);
  assert.deepEqual(lookups, [{ name: "Foshan Yunyue Stone Co., Ltd." }, {}]);
});

test("Revolut does not reuse a same-name counterparty with another account", async () => {
  const invoice = validateInvoice(baseInvoice);
  const matches = await findExactCounterparties({
    async listCounterparties() {
      return [{
        id: "revolut-recipient",
        name: "Acme Services Ltd.",
        profile_type: "business",
        accounts: [{
          id: "revolut-method",
          currency: "USD",
          account_no: "9999999999",
          routing_number: invoice.routingCode,
        }],
      }];
    },
  }, invoice, "business");

  assert.deepEqual(matches, []);
});

test("Revolut pays the chosen one of two duplicate saved counterparties", () => {
  const method = { id: "method", currency: "USD", account_no: "1234567890" };
  const matches = [
    { counterparty: { id: "bsr-1", name: "BSR Technology Inc" }, methods: [method] },
    { counterparty: { id: "bsr-2", name: "BSR Technology Inc." }, methods: [method] },
  ];

  assert.throws(() => chooseExactCounterparty(matches), /More than one exact Revolut counterparty/);
  assert.deepEqual(
    chooseExactCounterparty(matches, { providerRecipientId: "bsr-2", providerMethodId: "method" }),
    { counterpartyId: "bsr-2", paymentMethodId: "method" },
  );
  assert.throws(
    () => chooseExactCounterparty(matches, { providerRecipientId: "bsr-3", providerMethodId: "method" }),
    (error) => error.code === "saved_recipient_not_found",
  );
});

test("BIC8 and the equivalent XXX branch BIC share one identity", async () => {
  const invoice = validateInvoice({
    ...baseInvoice,
    bicSwift: "CHASUS33",
  });
  const revolutMatches = await findExactCounterparties({
    async listCounterparties() {
      return [{
        id: "revolut-recipient",
        name: invoice.recipientName,
        profile_type: "business",
        accounts: [{
          id: "revolut-method",
          currency: "USD",
          account_no: invoice.accountNumber,
          routing_number: invoice.routingCode,
          bic: "CHASUS33XXX",
        }],
      }];
    },
  }, invoice, "business");

  assert.equal(revolutMatches.length, 1);
  assert.equal(wiseRecipientMatches({
    id: "wise-recipient",
    name: invoice.recipientName,
    active: true,
    raw: {
      type: "swift_code",
      details: {
        accountNumber: invoice.accountNumber,
        abartn: invoice.routingCode,
        swiftCode: "CHASUS33XXX",
      },
    },
  }, invoice), true);
  assert.equal(mercuryRecipientMatches({
    id: "mercury-recipient",
    name: invoice.recipientName,
    status: "active",
    emails: [],
    raw: {
      internationalWireRoutingInfo: {
        accountNumber: invoice.accountNumber,
        swiftCode: "CHASUS33XXX",
      },
    },
  }, { ...invoice, routingCode: undefined }, "internationalWire", "business"), true);
});

test("Wise recipient matching ignores provider-formatted metadata", () => {
  const invoice = validateInvoice({
    ...baseInvoice,
    bicSwift: "CHASUS33",
  });

  assert.equal(wiseRecipientMatches({
    id: "wise-recipient",
    name: invoice.recipientName,
    active: true,
    raw: {
      type: "SwiftCode",
      details: {
        legalType: "PRIVATE",
        accountNumber: invoice.accountNumber,
        abartn: invoice.routingCode,
        swiftCode: "CHASUS33XXX",
      },
    },
  }, invoice), true);
});

test("Mercury only reclaims an ambiguous recipient creation", () => {
  const receipt = {
    provider: "mercury",
    credential_owner: "production",
    input_revision_id: "revision-1",
    input_fingerprint: "input",
    request_fingerprint: "request",
    idempotency_key: "key",
    status: "outcome_unknown",
    resource_id: null,
    context_resource_id: null,
    updated_at: new Date(0),
  };

  assert.equal(canReclaimMercuryRecipientCreation(receipt), true);
  assert.equal(canReclaimMercuryRecipientCreation({
    ...receipt,
    context_resource_id: "recipient-id",
  }), false);
});

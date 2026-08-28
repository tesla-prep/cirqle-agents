import assert from "node:assert/strict";
import test from "node:test";

import {
  buildCounterpartyRequest,
} from "../dist/payment-providers/revolut/counterparty-resolution.js";
import {
  MercuryDraftError,
  paymentMethod,
  recipientMatches as mercuryRecipientMatches,
  resolveRecipient as resolveMercuryRecipient,
} from "../dist/payment-providers/mercury/workflow.js";
import { InvoicePaymentDataError } from "../dist/payment-providers/shared/invoice-payment-data.js";
import {
  validateInvoice,
} from "../dist/payment-providers/shared/invoice-payment-data.js";
import {
  wiseProviderErrorDetails,
} from "../dist/payment-providers/wise/client.js";
import {
  buildRecipientRequest as buildWiseRecipientRequest,
} from "../dist/payment-providers/wise/workflow.js";

const invoice = {
  supplierName: "Synthetic Supplier Ltd",
  supplierAddress: null,
  supplierTaxId: null,
  supplierRegistrationId: null,
  paymentRecipientName: "Synthetic Supplier Ltd",
  paymentRecipientEmail: "billing@example.com",
  paymentRecipientAccountType: null,
  paymentRecipientAddressLine1: "10 Downing Street",
  paymentRecipientAddressCity: "London",
  paymentRecipientAddressState: null,
  paymentRecipientAddressPostCode: "SW1A 2AA",
  paymentRecipientAddressCountry: "GB",
  invoiceNumber: "INV-100",
  invoiceDate: null,
  amount: "125.00",
  currency: "GBP",
  dueDate: null,
  paymentReference: "INV-100",
  paymentPurpose: null,
  iban: "GB82WEST12345698765432",
  bicSwift: "NWBKGB2L",
  accountNumber: null,
  routingCode: null,
  bankName: null,
  bankCountry: "GB",
};

const hongKongSwiftInvoice = {
  ...invoice,
  paymentRecipientName: "Foshan Misimu furniture Co., Ltd.",
  paymentRecipientAccountType: "Business Account",
  paymentRecipientAddressLine1: "Lecong Town, Shunde District",
  paymentRecipientAddressCity: "Foshan",
  paymentRecipientAddressState: "Guangdong",
  paymentRecipientAddressPostCode: "528315",
  paymentRecipientAddressCountry: "CN",
  amount: "1030",
  currency: "USD",
  paymentReference: "001",
  iban: null,
  bicSwift: "CHASHKHH",
  accountNumber: "63003726751",
  routingCode: null,
  bankName: "JPMorgan Chase Bank N.A., Hong Kong Branch",
  bankCountry: "HK",
};

test("Revolut receives its required legal address as one nested object", () => {
  const request = buildCounterpartyRequest(
    [{ name: "address", required: true }],
    validateInvoice(invoice),
  );

  assert.deepEqual(request.address, {
    street_line1: "10 Downing Street",
    city: "London",
    country: "GB",
    postcode: "SW1A 2AA",
  });
});

test("a partial Revolut address is validated by Revolut instead of local guesses", () => {
  const request = buildCounterpartyRequest(
    [{ name: "address", required: true }],
    validateInvoice({ ...invoice, paymentRecipientAddressPostCode: null }),
  );

  assert.deepEqual(request.address, {
    street_line1: "10 Downing Street",
    city: "London",
    country: "GB",
  });
});

test("an invalid IBAN is identified for a natural agent clarification", () => {
  assert.throws(
    () => validateInvoice({ ...invoice, iban: "INVALID" }),
    (error) => {
      assert.ok(error instanceof InvoicePaymentDataError);
      assert.equal(error.message, "Invoice IBAN is invalid");
      assert.deepEqual(error.details?.invalidFields, ["iban"]);
      return true;
    },
  );
});

test("a Hong Kong SWIFT account is not forced through local routing-code rules", () => {
  const validated = validateInvoice(hongKongSwiftInvoice);

  assert.equal(validated.accountNumber, "63003726751");
  assert.equal(validated.bic, "CHASHKHH");
  assert.equal(validated.routingCode, undefined);
  assert.equal(validated.recipientAccountType, "BUSINESS ACCOUNT");
});

test("Revolut receives only the SWIFT fields requested by its requirements API", () => {
  const request = buildCounterpartyRequest(
    [
      { name: "company_name", required: true },
      { name: "account_no", required: true },
      { name: "bic", required: true },
      { name: "address", required: true },
    ],
    validateInvoice(hongKongSwiftInvoice),
  );

  assert.equal(request.account_no, "63003726751");
  assert.equal(request.bic, "CHASHKHH");
  assert.equal(request.routing_number, undefined);
  assert.equal(request.sort_code, undefined);
});

test("Revolut account-type options come from its requirements API", () => {
  assert.throws(
    () => buildCounterpartyRequest(
      [{
        name: "account_type",
        required: true,
        options: [{ value: "checking" }, { value: "savings" }],
      }],
      validateInvoice(hongKongSwiftInvoice),
    ),
    (error) => {
      assert.equal(error.code, "revolut_counterparty_details_required");
      assert.deepEqual(error.details, {
        missingFields: [],
        invalidFields: ["account_type"],
        availableOptions: { account_type: ["checking", "savings"] },
      });
      return true;
    },
  );
});

test("Wise builds a SWIFT recipient from its dynamic requirements without routing code", () => {
  const request = buildWiseRecipientRequest(
    [{
      type: "swift_code",
      fields: [
        { key: "details.legalType", required: true },
        { key: "details.accountNumber", required: true },
        { key: "details.swiftCode", required: true },
        { key: "details.address.firstLine", required: true },
        { key: "details.address.city", required: true },
        { key: "details.address.postCode", required: true },
        { key: "details.address.country", required: true },
      ],
    }],
    "123",
    validateInvoice(hongKongSwiftInvoice),
  );

  assert.equal(request.type, "swift_code");
  assert.deepEqual(request.details, {
    legalType: "BUSINESS",
    accountNumber: "63003726751",
    swiftCode: "CHASHKHH",
    address: {
      firstLine: "Lecong Town, Shunde District",
      city: "Foshan",
      state: "Guangdong",
      postCode: "528315",
      country: "CN",
    },
  });
});

test("Mercury can match an existing international-wire recipient without routing code", () => {
  const validated = validateInvoice(hongKongSwiftInvoice);
  const recipient = {
    id: "recipient-1",
    name: "Foshan Misimu furniture Co., Ltd.",
    status: "active",
    emails: [],
    raw: {
      internationalWireRoutingInfo: {
        accountNumber: "63003726751",
        swiftCode: "CHASHKHH",
      },
    },
  };

  assert.equal(mercuryRecipientMatches(recipient, validated), true);
  assert.equal(paymentMethod(validated), "internationalWire");
});

test("Mercury reports its real setup requirement for a new international recipient", async () => {
  await assert.rejects(
    () => resolveMercuryRecipient({}, validateInvoice(hongKongSwiftInvoice)),
    (error) => {
      assert.ok(error instanceof MercuryDraftError);
      assert.equal(error.code, "mercury_recipient_not_found");
      assert.match(error.message, /recipient invite or the Mercury dashboard/);
      return true;
    },
  );
});

test("Wise preserves provider validation details for the agent", () => {
  assert.deepEqual(
    wiseProviderErrorDetails(JSON.stringify({
      errors: [{
        message: "The SWIFT code is invalid",
        path: "details.swiftCode",
      }],
    })),
    {
      message: "The SWIFT code is invalid",
      invalidFields: ["bicSwift"],
    },
  );
});

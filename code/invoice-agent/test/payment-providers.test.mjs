import assert from "node:assert/strict";
import test from "node:test";

import {
  buildCounterpartyRequest,
} from "../dist/payment-providers/revolut/counterparty-resolution.js";
import { RevolutDraftError } from "../dist/payment-providers/revolut/errors.js";
import {
  validateInvoice,
} from "../dist/payment-providers/revolut/invoice-validation.js";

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

test("a missing Revolut address component is returned as an invoice field", () => {
  assert.throws(
    () => buildCounterpartyRequest(
      [{ name: "address", required: true }],
      validateInvoice({ ...invoice, paymentRecipientAddressPostCode: null }),
    ),
    (error) => {
      assert.ok(error instanceof RevolutDraftError);
      assert.deepEqual(error.details?.missingFields, [
        "paymentRecipientAddressPostCode",
      ]);
      return true;
    },
  );
});

test("an invalid IBAN is identified for a natural agent clarification", () => {
  assert.throws(
    () => validateInvoice({ ...invoice, iban: "INVALID" }),
    (error) => {
      assert.ok(error instanceof RevolutDraftError);
      assert.equal(error.message, "Invoice IBAN is invalid");
      assert.deepEqual(error.details?.invalidFields, ["iban"]);
      return true;
    },
  );
});

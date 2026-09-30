import assert from "node:assert/strict";
import test from "node:test";

import {
  mercuryDraftPaymentStatus,
  revolutDraftPaymentStatus,
  wiseDraftPaymentStatus,
} from "../dist/payment-providers/draft-payment-status.js";

test("Revolut: only completed payments count as paid; declined or deleted ones end the draft", () => {
  assert.equal(revolutDraftPaymentStatus(["CREATED"]), "drafted");
  assert.equal(revolutDraftPaymentStatus(["PENDING"]), "drafted");
  assert.equal(revolutDraftPaymentStatus(["COMPLETED"]), "payment_sent");
  assert.equal(revolutDraftPaymentStatus(["COMPLETED", "PENDING"]), "drafted");
  for (const state of ["REVERTED", "DECLINED", "CANCELLED", "FAILED", "DELETED"]) {
    assert.equal(revolutDraftPaymentStatus([state]), "missing", state);
  }
  assert.equal(revolutDraftPaymentStatus([]), "drafted");
  assert.equal(revolutDraftPaymentStatus([undefined]), "drafted");
  assert.equal(revolutDraftPaymentStatus(["SOMETHING_NEW"]), "drafted");
});

test("Mercury: an approved request is paid only once its transaction is sent", () => {
  assert.equal(mercuryDraftPaymentStatus("pendingApproval", []), "drafted");
  assert.equal(mercuryDraftPaymentStatus("rejected", []), "missing");
  assert.equal(mercuryDraftPaymentStatus("cancelled", []), "missing");
  assert.equal(mercuryDraftPaymentStatus("approved", []), "drafted");
  assert.equal(mercuryDraftPaymentStatus("approved", ["pending"]), "drafted");
  assert.equal(mercuryDraftPaymentStatus("approved", ["sent"]), "payment_sent");
  assert.equal(mercuryDraftPaymentStatus("approved", ["failed", "sent"]), "payment_sent");
  for (const status of ["cancelled", "failed", "reversed", "blocked"]) {
    assert.equal(mercuryDraftPaymentStatus("approved", [status]), "missing", status);
  }
  assert.equal(mercuryDraftPaymentStatus(undefined, []), "drafted");
});

test("Wise: an unfunded transfer waits, a sent one is paid, a cancelled or returned one is gone", () => {
  for (const status of ["incoming_payment_waiting", "incoming_payment_initiated", "processing", "funds_converted"]) {
    assert.equal(wiseDraftPaymentStatus(status), "drafted", status);
  }
  assert.equal(wiseDraftPaymentStatus("outgoing_payment_sent"), "payment_sent");
  for (const status of ["cancelled", "funds_refunded", "bounced_back", "charged_back"]) {
    assert.equal(wiseDraftPaymentStatus(status), "missing", status);
  }
});

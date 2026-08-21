import assert from "node:assert/strict";
import test from "node:test";

import { RespondIoGateway } from "../dist/respond-io-gateway.js";

const configuration = {
  respondIo: {
    apiToken: "test-token",
    baseUrl: "https://api.respond.io/v2",
    assignees: {
      reception: 10,
      sales: 11,
      support: 12,
      humanByChannel: {
        instagram: 20,
        messenger: 21,
        whatsapp: 22,
        sms: 23,
        email: 24,
      },
    },
  },
  limits: {
    respondIoTimeoutMs: 1_000,
    routingHistoryMessages: 10,
  },
};

const turn = {
  contactId: 42,
  channel: "email",
  sourceMessageId: "100",
};

test("an eventually-consistent assignment is retryable without a second write", async () => {
  const gateway = new RespondIoGateway(configuration);
  let assignmentVisible = false;
  let assignmentWrites = 0;
  gateway.client = {
    messaging: { list: async () => ({ items: [] }) },
    contacts: {
      get: async () => ({
        assignee: { id: assignmentVisible ? 11 : 10 },
      }),
    },
    conversations: {
      assign: async () => {
        assignmentWrites += 1;
      },
    },
  };

  const input = {
    decisionId: "reception:event-1",
    contactId: 42,
    destination: "sales",
    recordedAt: "2026-08-21T14:00:00.000Z",
    turn,
  };
  await assert.rejects(() => gateway.ensureAssignment(input), /unavailable/);

  assignmentVisible = true;
  const receipt = await gateway.ensureAssignment(input);

  assert.equal(receipt.status, "confirmed");
  assert.equal(receipt.providerReference, "11");
  assert.equal(assignmentWrites, 1);
});

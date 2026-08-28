import assert from "node:assert/strict";
import test from "node:test";

import {
  CustomerFacingConfigurationError,
  readCustomerFacingConfiguration,
} from "../dist/config.js";

function environment(overrides = {}) {
  return {
    CUSTOMER_FACING_MODEL_BASE_URL: "https://gbrain.example.com/v1",
    CUSTOMER_FACING_MODEL_AUTH_TOKEN: "model-secret",
    CUSTOMER_FACING_RESPOND_IO_API_TOKEN: "respond-secret",
    CUSTOMER_FACING_RESPOND_IO_SIGNING_KEY: "webhook-secret-value",
    CUSTOMER_FACING_RESPOND_IO_RECEPTION_ASSIGNEE_ID: "101",
    CUSTOMER_FACING_RESPOND_IO_SALES_ASSIGNEE_ID: "102",
    CUSTOMER_FACING_RESPOND_IO_SUPPORT_ASSIGNEE_ID: "103",
    CUSTOMER_FACING_RESPOND_IO_HUMAN_INSTAGRAM_ASSIGNEE_ID: "201",
    CUSTOMER_FACING_RESPOND_IO_HUMAN_MESSENGER_ASSIGNEE_ID: "201",
    CUSTOMER_FACING_RESPOND_IO_HUMAN_WHATSAPP_ASSIGNEE_ID: "201",
    CUSTOMER_FACING_RESPOND_IO_HUMAN_SMS_ASSIGNEE_ID: "201",
    CUSTOMER_FACING_RESPOND_IO_HUMAN_EMAIL_ASSIGNEE_ID: "201",
    CUSTOMER_FACING_ENABLED_CHANNELS: "messenger,email",
    CUSTOMER_FACING_GUIDELINES_MCP_URL:
      "https://learning-center.example.com/mcp",
    CUSTOMER_FACING_GUIDELINES_MCP_CLIENT_ID: "guidelines-client",
    CUSTOMER_FACING_GUIDELINES_MCP_CLIENT_SECRET: "guidelines-secret",
    CUSTOMER_FACING_AGENT_CONTENT_MCP_URL:
      "https://customer-context.example.com/mcp",
    CUSTOMER_FACING_AGENT_CONTENT_MCP_CLIENT_ID: "agent-content-client",
    CUSTOMER_FACING_AGENT_CONTENT_MCP_CLIENT_SECRET: "agent-content-secret",
    CUSTOMER_FACING_CUSTOMER_RECORDS_MCP_URL:
      "https://learning-center.example.com/mcp",
    CUSTOMER_FACING_CUSTOMER_RECORDS_MCP_CLIENT_ID: "records-client",
    CUSTOMER_FACING_CUSTOMER_RECORDS_MCP_CLIENT_SECRET: "records-secret",
    CUSTOMER_FACING_CONVERSATION_STATE_MCP_URL:
      "https://learning-center.example.com/mcp",
    CUSTOMER_FACING_CONVERSATION_STATE_MCP_CLIENT_ID: "state-client",
    CUSTOMER_FACING_CONVERSATION_STATE_MCP_CLIENT_SECRET: "state-secret",
    TEMPORAL_ADDRESS: "localhost:7233",
    TEMPORAL_NAMESPACE: "default",
    ...overrides,
  };
}

test("deployment starts with Reception effects disabled and explicit channels", () => {
  const configuration = readCustomerFacingConfiguration(environment());
  assert.equal(configuration.respondIo.receptionEnabled, false);
  assert.equal(configuration.respondIo.salesEnabled, false);
  assert.equal(configuration.respondIo.supportEnabled, false);
  assert.deepEqual(
    [...configuration.respondIo.enabledChannels],
    ["messenger", "email"],
  );
  assert.deepEqual(configuration.respondIo.signingKeys, ["webhook-secret-value"]);
  assert.equal(configuration.respondIo.assignees.humanByChannel.email, 201);
});

test("multiple Respond.io webhook signing keys support separate event subscriptions", () => {
  const configuration = readCustomerFacingConfiguration(
    environment({
      CUSTOMER_FACING_RESPOND_IO_SIGNING_KEY:
        "incoming-webhook-secret,outgoing-webhook-secret",
    }),
  );
  assert.deepEqual(configuration.respondIo.signingKeys, [
    "incoming-webhook-secret",
    "outgoing-webhook-secret",
  ]);
});

test("automated and human Respond.io assignees cannot overlap", () => {
  assert.throws(
    () =>
      readCustomerFacingConfiguration(
        environment({
          CUSTOMER_FACING_RESPOND_IO_HUMAN_EMAIL_ASSIGNEE_ID: "103",
        }),
      ),
    CustomerFacingConfigurationError,
  );
});

test("an unset channel allowlist leaves every enabled channel in scope", () => {
  const configuration = readCustomerFacingConfiguration(environment());
  assert.equal(configuration.respondIo.allowedChannelIds.size, 0);
});

test("a channel allowlist narrows the runtime to the listed channels", () => {
  const configuration = readCustomerFacingConfiguration(
    environment({
      CUSTOMER_FACING_RESPOND_IO_ALLOWED_CHANNEL_IDS: "544301, 527398",
    }),
  );
  assert.deepEqual(
    [...configuration.respondIo.allowedChannelIds].sort((a, b) => a - b),
    [527398, 544301],
  );
});

test("a malformed channel allowlist fails closed", () => {
  assert.throws(
    () =>
      readCustomerFacingConfiguration(
        environment({
          CUSTOMER_FACING_RESPOND_IO_ALLOWED_CHANNEL_IDS: "544301,not-an-id",
        }),
      ),
    CustomerFacingConfigurationError,
  );
});

test("unknown enabled channels fail closed", () => {
  assert.throws(
    () =>
      readCustomerFacingConfiguration(
        environment({ CUSTOMER_FACING_ENABLED_CHANNELS: "telegram" }),
      ),
    CustomerFacingConfigurationError,
  );
});

test("Agent Content and Customer Records require separate OAuth clients", () => {
  assert.throws(
    () =>
      readCustomerFacingConfiguration(
        environment({
          CUSTOMER_FACING_AGENT_CONTENT_MCP_CLIENT_ID: "records-client",
        }),
      ),
    CustomerFacingConfigurationError,
  );
});

test("Sales automation settings are deployment-owned and validated before enablement", () => {
  const configuration = readCustomerFacingConfiguration(
    environment({
      CUSTOMER_FACING_SALES_ENABLED: "true",
      CUSTOMER_FACING_SALES_QUALIFICATION_FIELDS: "start_month,study_goal",
      CUSTOMER_FACING_SALES_REQUIRED_QUALIFICATION_FIELDS: "start_month",
      CUSTOMER_FACING_SALES_CONVERSION_GOAL_IDS: "book_call",
      CUSTOMER_FACING_SALES_CHAT_FOLLOW_UP_MINUTES: "90",
      CUSTOMER_FACING_CRM_OUTCOMES_MCP_URL: "https://hubspot.example.com/mcp",
      CUSTOMER_FACING_CRM_OUTCOMES_MCP_CLIENT_ID: "outcomes-client",
      CUSTOMER_FACING_CRM_OUTCOMES_MCP_CLIENT_SECRET: "outcomes-secret",
    }),
  );
  assert.deepEqual(configuration.salesAutomation, {
    qualificationFields: ["start_month", "study_goal"],
    requiredQualificationFields: ["start_month"],
    conversionGoals: [
      {
        id: "book_call",
        name: "book_call",
        enabled: true,
        eligibility: "A sales manager should review this outcome.",
        requiredQualificationFields: [],
      },
    ],
    recoveryPolicy: { chatDelayMinutes: 90, emailDelayMinutes: 1_440 },
  });

  assert.throws(
    () => readCustomerFacingConfiguration(environment({
      CUSTOMER_FACING_SALES_ENABLED: "true",
      CUSTOMER_FACING_CRM_OUTCOMES_MCP_URL: "https://hubspot.example.com/mcp",
      CUSTOMER_FACING_CRM_OUTCOMES_MCP_CLIENT_ID: "outcomes-client",
      CUSTOMER_FACING_CRM_OUTCOMES_MCP_CLIENT_SECRET: "outcomes-secret",
    })),
    CustomerFacingConfigurationError,
  );
});

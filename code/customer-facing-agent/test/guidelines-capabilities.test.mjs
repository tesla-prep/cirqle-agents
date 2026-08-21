import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
  composeReceptionAcknowledgement,
  validateReplyPresentation,
} from "../dist/communication-guidelines.js";
import {
  CAPABILITY_SERVERS,
  CustomerCapabilityError,
  requireExactToolContracts,
  TOOL_CONTRACTS,
  validateAgentContentSnapshot,
} from "../dist/capabilities.js";

const channelRule = {
  maxCharacters: 500,
  maxLines: 10,
  emojiPolicy: "light",
  requiresGreeting: false,
  requiresSignoff: false,
};
const snapshot = {
  resourceId: "0f260cd7-17a6-4f1b-9f26-e780035820e7",
  resourceVersion: "v7",
  loadedAt: "2026-08-18T10:00:00.000Z",
  instructionsMarkdown: "Use clear, calm language.",
  defaultLanguage: "en",
  brandVoiceRules: [
    { ruleId: "voice.clear", instruction: "Be clear", prohibitedPhrases: [] },
  ],
  prohibitedBehaviours: [
    {
      ruleId: "global.no_ai",
      instruction: "Do not disclose automation",
      prohibitedPhrases: ["as an ai"],
    },
  ],
  channelRules: {
    instagram: channelRule,
    messenger: channelRule,
    whatsapp: channelRule,
    sms: { ...channelRule, maxLines: 2, emojiPolicy: "only_if_customer_used" },
    email: {
      ...channelRule,
      maxLines: 12,
      emojiPolicy: "none",
      requiresGreeting: true,
      requiresSignoff: true,
    },
    telegram: channelRule,
  },
};

test("current Communication Guidelines approve the deterministic neutral acknowledgement", () => {
  for (const channel of ["instagram", "messenger", "whatsapp", "sms", "email"]) {
    const result = validateReplyPresentation({
      candidate: composeReceptionAcknowledgement(channel),
      channel,
      customerUsedEmoji: false,
      expectedResourceId: snapshot.resourceId,
      evaluatedAt: "2026-08-18T10:01:00.000Z",
      maxSnapshotAgeMs: 300_000,
      snapshot,
    });
    assert.equal(result.approved, true, channel);
  }
});

test("email presentation accepts Russian greeting and signoff", () => {
  const result = validateReplyPresentation({
    candidate:
      "Здравствуйте!\n\nТестовая стоимость обучения — 100 USD.\n\nС уважением,\nCIRQLE",
    channel: "email",
    customerUsedEmoji: false,
    expectedResourceId: snapshot.resourceId,
    evaluatedAt: "2026-08-18T10:01:00.000Z",
    maxSnapshotAgeMs: 300_000,
    snapshot,
    mode: "agent",
  });

  assert.equal(result.approved, true);
});

test("presentation fails closed for stale rules and prohibited wording", () => {
  const stale = validateReplyPresentation({
    candidate: composeReceptionAcknowledgement("sms"),
    channel: "sms",
    customerUsedEmoji: false,
    expectedResourceId: snapshot.resourceId,
    evaluatedAt: "2026-08-18T11:00:00.000Z",
    maxSnapshotAgeMs: 300_000,
    snapshot,
  });
  assert.equal(stale.approved, false);
  assert.ok(stale.violatedRuleIds.includes("guidelines.current_version"));

  const prohibited = validateReplyPresentation({
    candidate: "As an AI, I will ask the support team to reply soon.",
    channel: "sms",
    customerUsedEmoji: false,
    expectedResourceId: snapshot.resourceId,
    evaluatedAt: "2026-08-18T10:01:00.000Z",
    maxSnapshotAgeMs: 300_000,
    snapshot,
  });
  assert.equal(prohibited.approved, false);
  assert.ok(prohibited.violatedRuleIds.includes("global.no_ai"));
  assert.ok(
    prohibited.violatedRuleIds.includes("reception.no_destination_disclosure"),
  );
});

test("capability startup rejects any structured tool contract drift", () => {
  const expected = [
    {
      name: "read_current",
      properties: {
        resource_id: ["string"],
        evaluated_at: ["string"],
      },
    },
  ];
  const tool = {
    name: "read_current",
    description: "",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["resource_id", "evaluated_at"],
      properties: {
        resource_id: { type: "string" },
        evaluated_at: { type: "string" },
      },
    },
  };
  assert.doesNotThrow(() => requireExactToolContracts([tool], expected));
  assert.throws(
    () =>
      requireExactToolContracts(
        [
          {
            ...tool,
            inputSchema: {
              ...tool.inputSchema,
              required: [...tool.inputSchema.required, "unexpected"],
              properties: {
                ...tool.inputSchema.properties,
                unexpected: { type: "string" },
              },
            },
          },
        ],
        expected,
      ),
    CustomerCapabilityError,
  );
});

test("Learning Center MCP schemas satisfy the agent preflight", () => {
  const nullableString = {
    anyOf: [{ type: "string" }, { type: "null" }],
  };
  const customerIdentitySchema = {
    type: "object",
    additionalProperties: false,
    required: ["email", "phone", "crm_identity"],
    properties: {
      email: nullableString,
      phone: nullableString,
      crm_identity: nullableString,
    },
  };
  const tools = [
    {
      name: "get_customer_routing_status",
      inputSchema: customerIdentitySchema,
    },
    {
      name: "get_customer_record",
      inputSchema: customerIdentitySchema,
    },
    {
      name: "get_agent_content_snapshot",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["namespace"],
        properties: { namespace: { type: "string" } },
      },
    },
  ];

  for (const serverTools of [tools.slice(0, 2), tools.slice(2)]) {
    const names = new Set(serverTools.map(tool => tool.name));
    assert.doesNotThrow(() =>
      requireExactToolContracts(
        serverTools,
        TOOL_CONTRACTS.filter(contract => names.has(contract.name)),
      ),
    );
  }

  const invalidCustomerTools = [
    {
      ...tools[0],
      inputSchema: {
        ...customerIdentitySchema,
        properties: {
          ...customerIdentitySchema.properties,
          email: { anyOf: [...nullableString.anyOf, { type: "number" }] },
        },
      },
    },
    tools[1],
  ];
  assert.throws(
    () =>
      requireExactToolContracts(
        invalidCustomerTools,
        TOOL_CONTRACTS.filter(contract =>
          invalidCustomerTools.some(tool => tool.name === contract.name),
        ),
      ),
    CustomerCapabilityError,
  );
});

test("customer knowledge accepts the exact integer result-limit schema", () => {
  const tool = {
    name: "search_customer_knowledge",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: [
        "query",
        "provider_contact_reference",
        "conversation_generation_id",
        "customer_record_id",
        "identity_binding_confirmed_at",
        "cursor",
        "max_results",
      ],
      properties: {
        query: { type: "string" },
        provider_contact_reference: { type: "string" },
        conversation_generation_id: { type: "string" },
        customer_record_id: { type: "string" },
        identity_binding_confirmed_at: { type: "string" },
        cursor: { anyOf: [{ type: "string" }, { type: "null" }] },
        max_results: { type: "integer" },
      },
    },
  };
  const contract = TOOL_CONTRACTS.filter(
    candidate => candidate.name === tool.name,
  );

  assert.doesNotThrow(() => requireExactToolContracts([tool], contract));
  assert.throws(
    () =>
      requireExactToolContracts(
        [
          {
            ...tool,
            inputSchema: {
              ...tool.inputSchema,
              properties: {
                ...tool.inputSchema.properties,
                max_results: { type: "number" },
              },
            },
          },
        ],
        contract,
      ),
    CustomerCapabilityError,
  );
});

test("every remote tool is granted by exactly one capability server", () => {
  const granted = CAPABILITY_SERVERS.flatMap(server => server.tools);
  assert.equal(
    new Set(granted).size,
    granted.length,
    "a tool granted twice would let one server borrow another's OAuth scope",
  );
  assert.deepEqual(
    [...granted].sort(),
    TOOL_CONTRACTS.map(contract => contract.name).sort(),
    "every declared tool needs a contract, and every contract an owning server",
  );
});

test("Agent Content enforces required Sales Knowledge and optional Support Knowledge", () => {
  const version = slot => {
    const payload = slot;
    return {
      slot,
      versionId: `${slot}-v1`,
      versionNumber: 1,
      contentHash: createHash("sha256")
        .update(JSON.stringify(payload))
        .digest("hex"),
      payload,
    };
  };
  const snapshot = {
    schemaVersion: "1",
    namespace: "sales",
    snapshotId: "sales-v1",
    resolvedAt: "2026-08-19T10:00:00.000Z",
    versions: [version("approved_qa")],
  };

  assert.equal(validateAgentContentSnapshot(snapshot, "sales"), snapshot);
  assert.throws(
    () => validateAgentContentSnapshot({
      ...snapshot,
      versions: [...snapshot.versions, version("sales_configuration")],
    }, "sales"),
    CustomerCapabilityError,
  );
  assert.doesNotThrow(() => validateAgentContentSnapshot({
    ...snapshot,
    namespace: "customer_support",
    snapshotId: "support-empty-v1",
    versions: [],
  }, "customer_support"));
  assert.doesNotThrow(() => validateAgentContentSnapshot({
    ...snapshot,
    namespace: "customer_support",
    snapshotId: "support-knowledge-v1",
  }, "customer_support"));
});

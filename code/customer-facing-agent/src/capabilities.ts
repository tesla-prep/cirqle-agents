import { createHash } from "node:crypto";

import {
  connectMcpServers,
  MCPServerStreamableHttp,
  type MCPServers,
} from "@openai/agents";
import { ClientCredentialsProvider } from "@modelcontextprotocol/sdk/client/auth-extensions.js";
import { z } from "zod";

import type {
  CapabilityConfiguration,
  CustomerFacingConfiguration,
} from "./config.js";
import {
  communicationGuidelinesSnapshotSchema,
  type CommunicationGuidelinesSnapshot,
} from "./communication-guidelines.js";
import type {
  AutomationPermissionRecord,
  AgentContentSnapshot,
  CommunicationChannel,
  ConversationOutcome,
  CustomerKnowledgeSnapshot,
  CustomerRecordLookup,
  CustomerRoutingStatusResult,
  DestinationActivation,
  ProviderEffectIntent,
  ProviderEffectReceipt,
  ReceptionRoutingDecision,
} from "./contracts.js";

const GUIDELINES_TOOL = "get_communication_guidelines";
const CUSTOMER_ROUTING_STATUS_TOOL = "get_customer_routing_status";
const CUSTOMER_RECORD_TOOL = "get_customer_record";
const AGENT_CONTENT_SNAPSHOT_TOOL = "get_agent_content_snapshot";
const CRM_OUTCOME_TOOL = "record_hubspot_conversation_outcome";
const CUSTOMER_KNOWLEDGE_TOOL = "search_customer_knowledge";
const ROUTING_DECISION_TOOL = "record_routing_decision";
const AUTOMATION_PERMISSION_TOOL = "record_automation_permission";
const EFFECT_INTENT_TOOL = "record_customer_effect_intent";
const EFFECT_RECEIPT_TOOL = "record_customer_effect_receipt";
const DESTINATION_ACTIVATION_TOOL = "record_destination_activation";
const MAX_MCP_OUTPUT_CHARACTERS = 64 * 1024;

type McpToolDefinition = Awaited<
  ReturnType<MCPServerStreamableHttp["listTools"]>
>[number];

type JsonSchemaNode = {
  type?: string | readonly string[];
  properties?: Readonly<Record<string, JsonSchemaNode>>;
  required?: readonly string[];
  additionalProperties?: boolean;
};

type ExpectedToolContract = {
  name: string;
  properties: Readonly<Record<string, readonly string[]>>;
  required?: readonly string[];
};

const TOOL_CONTRACTS: readonly ExpectedToolContract[] = [
  {
    name: GUIDELINES_TOOL,
    properties: {
      resource_id: ["string"],
      channel: ["string"],
      evaluated_at: ["string"],
    },
  },
  {
    name: CUSTOMER_ROUTING_STATUS_TOOL,
    properties: {
      provider_contact_reference: ["string"],
      email: ["string", "null"],
      phone: ["string", "null"],
      crm_identity: ["string", "null"],
    },
  },
  {
    name: CUSTOMER_RECORD_TOOL,
    properties: {
      provider_contact_reference: ["string"],
      email: ["string", "null"],
      phone: ["string", "null"],
      crm_identity: ["string", "null"],
    },
  },
  {
    name: AGENT_CONTENT_SNAPSHOT_TOOL,
    properties: {
      namespace: ["string"],
      evaluated_at: ["string"],
    },
  },
  {
    name: CRM_OUTCOME_TOOL,
    properties: {
      schemaVersion: ["string"],
      outcomeId: ["string"],
      producer: ["string"],
      customer: ["object"],
      properties: ["object"],
      followUp: ["object"],
    },
    required: [
      "schemaVersion",
      "outcomeId",
      "producer",
      "customer",
      "properties",
    ],
  },
  {
    name: CUSTOMER_KNOWLEDGE_TOOL,
    properties: {
      query: ["string"],
      provider_contact_reference: ["string"],
      conversation_generation_id: ["string"],
      customer_record_id: ["string"],
      identity_binding_confirmed_at: ["string"],
      cursor: ["string", "null"],
      max_results: ["number"],
    },
  },
  {
    name: ROUTING_DECISION_TOOL,
    properties: {
      decision_id: ["string"],
      source_event_id: ["string"],
      turn_id: ["string"],
      provider_contact_reference: ["string"],
      conversation_generation_id: ["string"],
      destination: ["string"],
      reason: ["string"],
      customer_status: ["string"],
      customer_status_source_version: ["string", "null"],
      purposes_json: ["string"],
      evidence_json: ["string"],
      created_at: ["string"],
    },
  },
  {
    name: AUTOMATION_PERMISSION_TOOL,
    properties: {
      permission_id: ["string"],
      source_event_id: ["string"],
      provider_contact_reference: ["string"],
      conversation_generation_id: ["string"],
      allowed: ["boolean"],
      reason: ["string"],
      evaluated_at: ["string"],
    },
  },
  {
    name: EFFECT_INTENT_TOOL,
    properties: {
      intent_id: ["string"],
      decision_id: ["string"],
      effect_kind: ["string"],
      guidelines_resource_version: ["string", "null"],
      created_at: ["string"],
    },
  },
  {
    name: EFFECT_RECEIPT_TOOL,
    properties: {
      receipt_id: ["string"],
      decision_id: ["string"],
      effect_kind: ["string"],
      status: ["string"],
      provider_reference: ["string", "null"],
      guidelines_resource_version: ["string", "null"],
      recorded_at: ["string"],
    },
  },
  {
    name: DESTINATION_ACTIVATION_TOOL,
    properties: {
      activation_id: ["string"],
      decision_id: ["string"],
      destination: ["string"],
      provider_contact_reference: ["string"],
      conversation_generation_id: ["string"],
      source_turn_json: ["string"],
      created_at: ["string"],
    },
  },
];

const customerRoutingStatusSchema = z
  .object({
    outcome: z.enum([
      "matched",
      "no_match",
      "ambiguous",
      "unavailable",
      "failed",
    ]),
    status: z.enum(["enrolled", "prospective", "unknown"]).optional(),
    sourceVersion: z.string().trim().min(1).max(200).nullable(),
  })
  .strict();

const agentContentSnapshotSchema = z
  .object({
    schemaVersion: z.literal("1"),
    namespace: z.enum(["sales", "customer_support"]),
    snapshotId: z.string().trim().min(1).max(200),
    resolvedAt: z.iso.datetime({ offset: true }),
    versions: z
      .array(
        z
          .object({
            slot: z.string().trim().min(1).max(200),
            versionId: z.string().trim().min(1).max(200),
            versionNumber: z.number().int().positive(),
            contentHash: z.string().regex(/^[a-f0-9]{64}$/i),
            payload: z.unknown(),
          })
          .strict(),
      )
      .min(1)
      .max(20),
  })
  .strict();

const agentContentResultSchema = z
  .object({
    status: z.enum(["ready", "not_ready"]),
    snapshot: agentContentSnapshotSchema.nullable(),
  })
  .strict();

const customerRecordResultSchema = z.discriminatedUnion("outcome", [
  z
    .object({
      outcome: z.literal("matched"),
      status: z.enum(["enrolled", "prospective", "unknown"]),
      sourceVersion: z.string().trim().min(1).max(300),
      record: z
        .object({
          source: z.literal("hubspot"),
          recordId: z.string().trim().min(1).max(200),
          lifecycleStage: z.string().trim().min(1).max(200).nullable(),
          profile: z.record(z.string().max(200), z.string().max(10_000)),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      outcome: z.enum(["no_match", "ambiguous", "unavailable", "failed"]),
      sourceVersion: z.string().trim().min(1).max(300).nullable(),
    })
    .strict(),
]);

const crmOutcomeResultSchema = z.discriminatedUnion("status", [
  z
    .object({
      schemaVersion: z.literal("1"),
      status: z.enum(["created", "updated"]),
      recordId: z.string().trim().min(1).max(200),
      task: z
        .object({
          status: z.enum(["created", "updated"]),
          taskId: z.string().trim().min(1).max(200),
        })
        .strict()
        .optional(),
    })
    .strict(),
  z
    .object({
      schemaVersion: z.literal("1"),
      status: z.literal("review_required"),
      reason: z.string().trim().min(1).max(200),
    })
    .strict(),
]);

const customerKnowledgeResultSchema = z
  .object({
    status: z.enum(["ok", "no_results"]),
    snapshotId: z.string().trim().min(1).max(500),
    results: z
      .array(
        z
          .object({
            sourceId: z.string().trim().min(1).max(500),
            contentHash: z.string().regex(/^[a-f0-9]{64}$/i),
            text: z.string().trim().min(1).max(20_000),
            updatedAt: z.iso.datetime({ offset: true }).nullable(),
          })
          .strict(),
      )
      .max(20),
    nextCursor: z.string().trim().min(1).max(1_000).nullable(),
  })
  .strict();

const recordResultSchema = z
  .object({
    recordId: z.string().trim().min(1).max(300),
    duplicate: z.boolean(),
  })
  .strict();

const REQUIRED_AGENT_CONTENT_SLOTS = {
  sales: new Set([
    "speaking_guidelines",
    "offering_context",
    "approved_qa",
    "sales_configuration",
  ]),
  customer_support: new Set([
    "wording_guidelines",
    "approved_qa",
    "question_funnel_configuration",
  ]),
} as const;

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value != null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map(key => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function validateAgentContentSnapshot(
  snapshot: AgentContentSnapshot,
  namespace: AgentContentSnapshot["namespace"],
): AgentContentSnapshot {
  const expectedSlots = REQUIRED_AGENT_CONTENT_SLOTS[namespace];
  const actualSlots = new Set(snapshot.versions.map(version => version.slot));
  if (
    snapshot.namespace !== namespace ||
    actualSlots.size !== snapshot.versions.length ||
    actualSlots.size !== expectedSlots.size ||
    [...expectedSlots].some(slot => !actualSlots.has(slot)) ||
    snapshot.versions.some(
      version => sha256(stableJson(version.payload)) !== version.contentHash,
    )
  ) {
    throw new CustomerCapabilityError("contract");
  }
  return snapshot;
}

/** @public Contract-test seam for typed capability failures. */
export class CustomerCapabilityError extends Error {
  constructor(readonly code: "auth" | "contract" | "timeout" | "unavailable") {
    super(`Customer capability failed: ${code}.`);
    this.name = "CustomerCapabilityError";
  }
}

function createCredentials(
  capability: CapabilityConfiguration,
  name: string,
): ClientCredentialsProvider {
  const options = {
    clientId: capability.clientId,
    clientSecret: capability.clientSecret,
    clientName: `cirqle-customer-facing-${name}`,
    scope: capability.scope,
  };
  return Object.assign(new ClientCredentialsProvider(options), {
    addClientAuthentication(
      _headers: Headers,
      parameters: URLSearchParams,
    ): void {
      parameters.set("client_id", options.clientId);
      parameters.set("client_secret", options.clientSecret);
    },
  });
}

function createServer(options: {
  name: string;
  capability: CapabilityConfiguration;
  allowedTools: readonly string[];
  timeoutMs: number;
}): MCPServerStreamableHttp {
  return new MCPServerStreamableHttp({
    name: options.name,
    url: options.capability.mcpUrl,
    cacheToolsList: true,
    timeout: options.timeoutMs,
    authProvider: createCredentials(options.capability, options.name),
    toolFilter: { allowedToolNames: [...options.allowedTools] },
    useStructuredContent: false,
    errorFunction: null,
  });
}

function exactSet(
  actual: readonly string[] | undefined,
  expected: readonly string[],
): boolean {
  return (
    actual !== undefined &&
    actual.length === expected.length &&
    expected.every(item => actual.includes(item))
  );
}

function schemaTypes(node: JsonSchemaNode | undefined): readonly string[] {
  if (!node?.type) return [];
  return typeof node.type === "string" ? [node.type] : node.type;
}

/** @public Contract-test seam for fail-closed MCP validation. */
export function requireExactToolContracts(
  tools: readonly McpToolDefinition[],
  expected: readonly ExpectedToolContract[],
): void {
  if (tools.length !== expected.length) {
    throw new CustomerCapabilityError("contract");
  }
  for (const contract of expected) {
    const tool = tools.find(candidate => candidate.name === contract.name);
    const schema = tool?.inputSchema as JsonSchemaNode | undefined;
    const expectedProperties = Object.keys(contract.properties);
    if (
      !schema ||
      schema.type !== "object" ||
      schema.additionalProperties !== false ||
      !schema.properties ||
      !exactSet(Object.keys(schema.properties), expectedProperties) ||
      !exactSet(schema.required, contract.required ?? expectedProperties) ||
      expectedProperties.some(
        property =>
          !exactSet(
            schemaTypes(schema.properties?.[property]),
            contract.properties[property] ?? [],
          ),
      )
    ) {
      throw new CustomerCapabilityError("contract");
    }
  }
}

function parseTextResult(
  result: Awaited<ReturnType<MCPServerStreamableHttp["callToolResult"]>>,
): JsonValue {
  if (
    result.isError === true ||
    result.content.length !== 1 ||
    result.content[0]?.type !== "text" ||
    typeof result.content[0].text !== "string" ||
    result.content[0].text.length > MAX_MCP_OUTPUT_CHARACTERS
  ) {
    throw new CustomerCapabilityError("contract");
  }
  try {
    return JSON.parse(result.content[0].text) as JsonValue;
  } catch {
    throw new CustomerCapabilityError("contract");
  }
}

type JsonPrimitive = string | number | boolean | null;
type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

function classifyFailure(error: unknown): never {
  if (error instanceof CustomerCapabilityError) throw error;
  const name = error instanceof Error ? error.name : "";
  if (/auth|unauthor|forbidden/i.test(name)) {
    throw new CustomerCapabilityError("auth");
  }
  if (/timeout|abort/i.test(name)) {
    throw new CustomerCapabilityError("timeout");
  }
  throw new CustomerCapabilityError("unavailable");
}

export class CustomerCapabilities {
  private readonly guidelines: MCPServerStreamableHttp;
  private readonly agentContent: MCPServerStreamableHttp;
  private readonly customerRecords: MCPServerStreamableHttp;
  private readonly conversationState: MCPServerStreamableHttp;
  private readonly crmOutcomes: MCPServerStreamableHttp | null;
  private readonly knowledge: MCPServerStreamableHttp | null;
  private managedServers: MCPServers | undefined;
  private readonly guidelinesResourceId: string;

  constructor(configuration: CustomerFacingConfiguration) {
    const timeoutMs = configuration.limits.remoteTimeoutMs;
    this.guidelinesResourceId = configuration.guidelinesResourceId;
    this.guidelines = createServer({
      name: "communication-guidelines",
      capability: configuration.capabilities.guidelines,
      allowedTools: [GUIDELINES_TOOL],
      timeoutMs,
    });
    this.agentContent = createServer({
      name: "agent-content",
      capability: configuration.capabilities.agentContent,
      allowedTools: [AGENT_CONTENT_SNAPSHOT_TOOL],
      timeoutMs,
    });
    this.customerRecords = createServer({
      name: "customer-context",
      capability: configuration.capabilities.customerRecords,
      allowedTools: [CUSTOMER_ROUTING_STATUS_TOOL, CUSTOMER_RECORD_TOOL],
      timeoutMs,
    });
    this.conversationState = createServer({
      name: "customer-conversation-state",
      capability: configuration.capabilities.conversationState,
      allowedTools: [
        ROUTING_DECISION_TOOL,
        AUTOMATION_PERMISSION_TOOL,
        EFFECT_INTENT_TOOL,
        EFFECT_RECEIPT_TOOL,
        DESTINATION_ACTIVATION_TOOL,
      ],
      timeoutMs,
    });
    this.crmOutcomes = configuration.capabilities.crmOutcomes
      ? createServer({
          name: "crm-outcomes",
          capability: configuration.capabilities.crmOutcomes,
          allowedTools: [CRM_OUTCOME_TOOL],
          timeoutMs,
        })
      : null;
    this.knowledge = configuration.capabilities.knowledge
      ? createServer({
          name: "customer-knowledge",
          capability: configuration.capabilities.knowledge,
          allowedTools: [CUSTOMER_KNOWLEDGE_TOOL],
          timeoutMs,
        })
      : null;
  }

  async connectAndPreflight(): Promise<void> {
    try {
      const servers = [
        this.guidelines,
        this.agentContent,
        this.customerRecords,
        this.conversationState,
        ...(this.crmOutcomes ? [this.crmOutcomes] : []),
        ...(this.knowledge ? [this.knowledge] : []),
      ];
      this.managedServers = await connectMcpServers(
        servers,
        {
          connectTimeoutMs: 20_000,
          closeTimeoutMs: 20_000,
          connectInParallel: true,
          strict: true,
        },
      );
      const [
        guidelines,
        agentContent,
        customerRecords,
        conversationState,
        crmOutcomes,
        knowledge,
      ] =
        await Promise.all([
          this.guidelines.listTools(),
          this.agentContent.listTools(),
          this.customerRecords.listTools(),
          this.conversationState.listTools(),
          this.crmOutcomes?.listTools(),
          this.knowledge?.listTools(),
        ]);
      requireExactToolContracts(guidelines, [TOOL_CONTRACTS[0]!]);
      requireExactToolContracts(agentContent, [TOOL_CONTRACTS[3]!]);
      requireExactToolContracts(customerRecords, TOOL_CONTRACTS.slice(1, 3));
      requireExactToolContracts(conversationState, TOOL_CONTRACTS.slice(6));
      if (crmOutcomes) {
        requireExactToolContracts(crmOutcomes, [TOOL_CONTRACTS[4]!]);
      }
      if (knowledge) {
        requireExactToolContracts(knowledge, [TOOL_CONTRACTS[5]!]);
      }
    } catch (error) {
      await this.close();
      classifyFailure(error);
    }
  }

  async getCommunicationGuidelines(
    channel: CommunicationChannel,
    evaluatedAt: string,
  ): Promise<CommunicationGuidelinesSnapshot> {
    try {
      const result = await this.guidelines.callToolResult(
        GUIDELINES_TOOL,
        {
          resource_id: this.guidelinesResourceId,
          channel,
          evaluated_at: evaluatedAt,
        },
        null,
      );
      return communicationGuidelinesSnapshotSchema.parse(parseTextResult(result));
    } catch (error) {
      classifyFailure(error);
    }
  }

  async getCustomerRoutingStatus(input: {
    contactId: number;
    email: string | null;
    phone: string | null;
    crmIdentity: string | null;
  }): Promise<CustomerRoutingStatusResult> {
    try {
      const result = await this.agentContent.callToolResult(
        CUSTOMER_ROUTING_STATUS_TOOL,
        {
          provider_contact_reference: String(input.contactId),
          email: input.email,
          phone: input.phone,
          crm_identity: input.crmIdentity,
        },
        null,
      );
      const parsed = customerRoutingStatusSchema.parse(parseTextResult(result));
      if (parsed.outcome === "matched" && parsed.status) {
        return { status: parsed.status, sourceVersion: parsed.sourceVersion };
      }
      if (parsed.outcome === "no_match") {
        return { status: "unknown", sourceVersion: parsed.sourceVersion };
      }
      return { status: "unavailable", sourceVersion: parsed.sourceVersion };
    } catch (error) {
      classifyFailure(error);
    }
  }

  async getAgentContentSnapshot(
    namespace: "sales" | "customer_support",
    evaluatedAt: string,
  ): Promise<AgentContentSnapshot | null> {
    try {
      const result = await this.customerRecords.callToolResult(
        AGENT_CONTENT_SNAPSHOT_TOOL,
        { namespace, evaluated_at: evaluatedAt },
        null,
      );
      const parsed = agentContentResultSchema.parse(parseTextResult(result));
      if (parsed.status !== "ready" || parsed.snapshot == null) return null;
      return validateAgentContentSnapshot(
        parsed.snapshot as AgentContentSnapshot,
        namespace,
      );
    } catch (error) {
      classifyFailure(error);
    }
  }

  async getCustomerRecord(input: {
    contactId: number;
    email: string | null;
    phone: string | null;
    crmIdentity: string | null;
  }): Promise<CustomerRecordLookup> {
    try {
      const result = await this.customerRecords.callToolResult(
        CUSTOMER_RECORD_TOOL,
        {
          provider_contact_reference: String(input.contactId),
          email: input.email,
          phone: input.phone,
          crm_identity: input.crmIdentity,
        },
        null,
      );
      return customerRecordResultSchema.parse(
        parseTextResult(result),
      ) as CustomerRecordLookup;
    } catch (error) {
      classifyFailure(error);
    }
  }

  async recordConversationOutcome(
    outcome: ConversationOutcome,
  ): Promise<"recorded" | "review_required"> {
    if (!this.crmOutcomes) throw new CustomerCapabilityError("unavailable");
    const customer = {
      ...(outcome.customer.hubspotRecordId
        ? { hubspotRecordId: outcome.customer.hubspotRecordId }
        : {}),
      ...(outcome.customer.email ? { email: outcome.customer.email } : {}),
      ...(outcome.customer.phone ? { phone: outcome.customer.phone } : {}),
    };
    try {
      const result = await this.crmOutcomes.callToolResult(
        CRM_OUTCOME_TOOL,
        {
          schemaVersion: outcome.schemaVersion,
          outcomeId: outcome.outcomeId,
          producer: outcome.producer,
          customer,
          properties: outcome.properties,
          ...(outcome.followUp ? { followUp: outcome.followUp } : {}),
        },
        null,
      );
      const parsed = crmOutcomeResultSchema.parse(parseTextResult(result));
      return parsed.status === "review_required"
        ? "review_required"
        : "recorded";
    } catch (error) {
      classifyFailure(error);
    }
  }

  async searchCustomerKnowledge(input: {
    query: string;
    contactId: number;
    conversationGenerationId: string;
    customerRecordId: string;
    identityBindingConfirmedAt: string;
  }): Promise<CustomerKnowledgeSnapshot> {
    if (!this.knowledge) throw new CustomerCapabilityError("unavailable");
    try {
      const results: CustomerKnowledgeSnapshot["results"][number][] = [];
      const seenCursors = new Set<string>();
      let cursor: string | null = null;
      let snapshotId: string | null = null;
      for (let page = 0; page < 25; page += 1) {
        const result = await this.knowledge.callToolResult(
          CUSTOMER_KNOWLEDGE_TOOL,
          {
            query: input.query,
            provider_contact_reference: String(input.contactId),
            conversation_generation_id: input.conversationGenerationId,
            customer_record_id: input.customerRecordId,
            identity_binding_confirmed_at: input.identityBindingConfirmedAt,
            cursor,
            max_results: 20,
          },
          null,
        );
        const parsed = customerKnowledgeResultSchema.parse(
          parseTextResult(result),
        );
        if (snapshotId != null && parsed.snapshotId !== snapshotId) {
          throw new CustomerCapabilityError("contract");
        }
        snapshotId = parsed.snapshotId;
        for (const item of parsed.results) {
          if (sha256(item.text) !== item.contentHash) {
            throw new CustomerCapabilityError("contract");
          }
          results.push(item);
          if (results.length > 500) {
            throw new CustomerCapabilityError("contract");
          }
        }
        if (parsed.nextCursor == null) {
          return { snapshotId, results };
        }
        if (seenCursors.has(parsed.nextCursor)) {
          throw new CustomerCapabilityError("contract");
        }
        seenCursors.add(parsed.nextCursor);
        cursor = parsed.nextCursor;
      }
      throw new CustomerCapabilityError("contract");
    } catch (error) {
      classifyFailure(error);
    }
  }

  async recordRoutingDecision(decision: ReceptionRoutingDecision): Promise<void> {
    await this.record(ROUTING_DECISION_TOOL, {
      decision_id: decision.decisionId,
      source_event_id: decision.sourceEventId,
      turn_id: decision.turnId,
      provider_contact_reference: String(decision.contactId),
      conversation_generation_id: decision.conversationGenerationId,
      destination: decision.destination,
      reason: decision.reason,
      customer_status: decision.customerStatus,
      customer_status_source_version: decision.customerStatusSourceVersion,
      purposes_json: JSON.stringify(decision.purposes),
      evidence_json: JSON.stringify(decision.evidence),
      created_at: decision.createdAt,
    });
  }

  async recordAutomationPermission(
    record: AutomationPermissionRecord,
  ): Promise<void> {
    await this.record(AUTOMATION_PERMISSION_TOOL, {
      permission_id: record.permissionId,
      source_event_id: record.sourceEventId,
      provider_contact_reference: String(record.contactId),
      conversation_generation_id: record.conversationGenerationId,
      allowed: record.allowed,
      reason: record.reason,
      evaluated_at: record.evaluatedAt,
    });
  }

  async recordEffectReceipt(receipt: ProviderEffectReceipt): Promise<void> {
    await this.record(EFFECT_RECEIPT_TOOL, {
      receipt_id: receipt.receiptId,
      decision_id: receipt.decisionId,
      effect_kind: receipt.kind,
      status: receipt.status,
      provider_reference: receipt.providerReference,
      guidelines_resource_version: receipt.guidelinesResourceVersion,
      recorded_at: receipt.recordedAt,
    });
  }

  async recordEffectIntent(intent: ProviderEffectIntent): Promise<void> {
    await this.record(EFFECT_INTENT_TOOL, {
      intent_id: intent.intentId,
      decision_id: intent.decisionId,
      effect_kind: intent.kind,
      guidelines_resource_version: intent.guidelinesResourceVersion,
      created_at: intent.createdAt,
    });
  }

  async recordDestinationActivation(
    activation: DestinationActivation,
  ): Promise<void> {
    await this.record(DESTINATION_ACTIVATION_TOOL, {
      activation_id: activation.activationId,
      decision_id: activation.decisionId,
      destination: activation.destination,
      provider_contact_reference: String(activation.originalTurn.contactId),
      conversation_generation_id: activation.conversationGenerationId,
      source_turn_json: JSON.stringify(activation.originalTurn),
      created_at: activation.createdAt,
    });
  }

  private async record(
    toolName: string,
    payload: Readonly<Record<string, JsonPrimitive>>,
  ): Promise<void> {
    try {
      const result = await this.conversationState.callToolResult(
        toolName,
        payload,
        null,
      );
      recordResultSchema.parse(parseTextResult(result));
    } catch (error) {
      classifyFailure(error);
    }
  }

  async close(): Promise<void> {
    const managedServers = this.managedServers;
    this.managedServers = undefined;
    if (managedServers) await managedServers.close().catch(() => undefined);
  }
}

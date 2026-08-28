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
const IDENTITY_BINDING_TOOL = "record_customer_identity_binding";
const MAX_MCP_OUTPUT_CHARACTERS = 64 * 1024;

type McpToolDefinition = Awaited<
  ReturnType<MCPServerStreamableHttp["listTools"]>
>[number];

type JsonSchemaNode = {
  type?: string | readonly string[];
  anyOf?: readonly JsonSchemaNode[];
  properties?: Readonly<Record<string, JsonSchemaNode>>;
  required?: readonly string[];
  additionalProperties?: boolean;
};

type ExpectedToolContract = {
  name: string;
  properties: Readonly<Record<string, readonly string[]>>;
  required?: readonly string[];
};

/** @public Contract-test seam for the exact remote tool surface. */
export const TOOL_CONTRACTS: readonly ExpectedToolContract[] = [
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
      email: ["string", "null"],
      phone: ["string", "null"],
      crm_identity: ["string", "null"],
    },
  },
  {
    name: CUSTOMER_RECORD_TOOL,
    properties: {
      email: ["string", "null"],
      phone: ["string", "null"],
      crm_identity: ["string", "null"],
    },
  },
  {
    name: AGENT_CONTENT_SNAPSHOT_TOOL,
    properties: {
      namespace: ["string"],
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
      max_results: ["integer"],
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
  {
    name: IDENTITY_BINDING_TOOL,
    properties: {
      binding_id: ["string"],
      provider_contact_reference: ["string"],
      conversation_generation_id: ["string"],
      customer_record_id: ["string"],
      source_version: ["string"],
      confirmed_at: ["string"],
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

const AGENT_CONTENT_SLOT_POLICY: Readonly<
  Record<
    AgentContentSnapshot["namespace"],
    { required: ReadonlySet<string>; allowed: ReadonlySet<string> }
  >
> = {
  sales: {
    required: new Set(["approved_qa"]),
    allowed: new Set(["approved_qa", "sales_configuration"]),
  },
  customer_support: {
    required: new Set(),
    allowed: new Set(["approved_qa"]),
  },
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

/** @public Contract-test seam for capability-specific Agent Content snapshots. */
export function validateAgentContentSnapshot(
  snapshot: AgentContentSnapshot,
  namespace: AgentContentSnapshot["namespace"],
): AgentContentSnapshot {
  const policy = AGENT_CONTENT_SLOT_POLICY[namespace];
  const actualSlots = new Set(snapshot.versions.map(version => version.slot));
  if (
    snapshot.namespace !== namespace ||
    actualSlots.size !== snapshot.versions.length ||
    [...actualSlots].some(slot => !policy.allowed.has(slot)) ||
    [...policy.required].some(slot => !actualSlots.has(slot)) ||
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
  if (!node) return [];
  const direct =
    typeof node.type === "string" ? [node.type] : (node.type ?? []);
  return [...new Set([...direct, ...(node.anyOf?.flatMap(schemaTypes) ?? [])])];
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

type CapabilityServer = {
  server: MCPServerStreamableHttp;
  tools: readonly string[];
};

/**
 * @public Contract-test seam. Each tool is granted by exactly one server, and
 * calls are routed from this same table, so a tool can never be sent to a
 * server that does not hold its OAuth scope.
 */
export const CAPABILITY_SERVERS: readonly {
  name: string;
  capability: keyof CustomerFacingConfiguration["capabilities"];
  tools: readonly string[];
}[] = [
  {
    name: "communication-guidelines",
    capability: "guidelines",
    tools: [GUIDELINES_TOOL],
  },
  {
    name: "agent-content",
    capability: "agentContent",
    tools: [AGENT_CONTENT_SNAPSHOT_TOOL],
  },
  {
    name: "customer-context",
    capability: "customerRecords",
    tools: [CUSTOMER_ROUTING_STATUS_TOOL, CUSTOMER_RECORD_TOOL],
  },
  {
    name: "customer-conversation-state",
    capability: "conversationState",
    tools: [
      ROUTING_DECISION_TOOL,
      AUTOMATION_PERMISSION_TOOL,
      EFFECT_INTENT_TOOL,
      EFFECT_RECEIPT_TOOL,
      DESTINATION_ACTIVATION_TOOL,
      IDENTITY_BINDING_TOOL,
    ],
  },
  { name: "crm-outcomes", capability: "crmOutcomes", tools: [CRM_OUTCOME_TOOL] },
  {
    name: "customer-knowledge",
    capability: "knowledge",
    tools: [CUSTOMER_KNOWLEDGE_TOOL],
  },
];

function toolContract(name: string): ExpectedToolContract {
  const contract = TOOL_CONTRACTS.find(candidate => candidate.name === name);
  if (!contract) throw new CustomerCapabilityError("contract");
  return contract;
}

export class CustomerCapabilities {
  private readonly servers: readonly CapabilityServer[];
  private readonly serverByTool: ReadonlyMap<string, MCPServerStreamableHttp>;
  private managedServers: MCPServers | undefined;
  private readonly guidelinesResourceId: string;

  constructor(configuration: CustomerFacingConfiguration) {
    const timeoutMs = configuration.limits.remoteTimeoutMs;
    this.guidelinesResourceId = configuration.guidelinesResourceId;
    const servers: CapabilityServer[] = [];
    const serverByTool = new Map<string, MCPServerStreamableHttp>();
    for (const declaration of CAPABILITY_SERVERS) {
      const capability = configuration.capabilities[declaration.capability];
      if (!capability) continue;
      const server = createServer({
        name: declaration.name,
        capability,
        allowedTools: declaration.tools,
        timeoutMs,
      });
      servers.push({ server, tools: declaration.tools });
      for (const tool of declaration.tools) serverByTool.set(tool, server);
    }
    this.servers = servers;
    this.serverByTool = serverByTool;
  }

  async connectAndPreflight(): Promise<void> {
    try {
      this.managedServers = await connectMcpServers(
        this.servers.map(entry => entry.server),
        {
          connectTimeoutMs: 20_000,
          closeTimeoutMs: 20_000,
          connectInParallel: true,
          strict: true,
        },
      );
      await Promise.all(
        this.servers.map(async entry => {
          requireExactToolContracts(
            await entry.server.listTools(),
            entry.tools.map(toolContract),
          );
        }),
      );
    } catch (error) {
      await this.close();
      classifyFailure(error);
    }
  }

  private async callTool(
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<JsonValue> {
    const server = this.serverByTool.get(toolName);
    if (!server) throw new CustomerCapabilityError("unavailable");
    return parseTextResult(await server.callToolResult(toolName, args, null));
  }

  async getCommunicationGuidelines(
    channel: CommunicationChannel,
    evaluatedAt: string,
  ): Promise<CommunicationGuidelinesSnapshot> {
    try {
      return communicationGuidelinesSnapshotSchema.parse(
        await this.callTool(GUIDELINES_TOOL, {
          resource_id: this.guidelinesResourceId,
          channel,
          evaluated_at: evaluatedAt,
        }),
      );
    } catch (error) {
      classifyFailure(error);
    }
  }

  async getCustomerRoutingStatus(input: {
    email: string | null;
    phone: string | null;
    crmIdentity: string | null;
  }): Promise<CustomerRoutingStatusResult> {
    try {
      const parsed = customerRoutingStatusSchema.parse(
        await this.callTool(CUSTOMER_ROUTING_STATUS_TOOL, {
          email: input.email,
          phone: input.phone,
          crm_identity: input.crmIdentity,
        }),
      );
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
  ): Promise<AgentContentSnapshot | null> {
    try {
      const parsed = agentContentResultSchema.parse(
        await this.callTool(AGENT_CONTENT_SNAPSHOT_TOOL, {
          namespace,
        }),
      );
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
    email: string | null;
    phone: string | null;
    crmIdentity: string | null;
  }): Promise<CustomerRecordLookup> {
    try {
      return customerRecordResultSchema.parse(
        await this.callTool(CUSTOMER_RECORD_TOOL, {
          email: input.email,
          phone: input.phone,
          crm_identity: input.crmIdentity,
        }),
      ) as CustomerRecordLookup;
    } catch (error) {
      classifyFailure(error);
    }
  }

  async recordConversationOutcome(
    outcome: ConversationOutcome,
  ): Promise<"recorded" | "review_required"> {
    const customer = {
      ...(outcome.customer.hubspotRecordId
        ? { hubspotRecordId: outcome.customer.hubspotRecordId }
        : {}),
      ...(outcome.customer.email ? { email: outcome.customer.email } : {}),
      ...(outcome.customer.phone ? { phone: outcome.customer.phone } : {}),
    };
    try {
      const parsed = crmOutcomeResultSchema.parse(
        await this.callTool(CRM_OUTCOME_TOOL, {
          schemaVersion: outcome.schemaVersion,
          outcomeId: outcome.outcomeId,
          producer: outcome.producer,
          customer,
          properties: outcome.properties,
          ...(outcome.followUp ? { followUp: outcome.followUp } : {}),
        }),
      );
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
    try {
      const results: CustomerKnowledgeSnapshot["results"][number][] = [];
      const seenCursors = new Set<string>();
      let cursor: string | null = null;
      let snapshotId: string | null = null;
      for (let page = 0; page < 25; page += 1) {
        const parsed = customerKnowledgeResultSchema.parse(
          await this.callTool(CUSTOMER_KNOWLEDGE_TOOL, {
            query: input.query,
            provider_contact_reference: String(input.contactId),
            conversation_generation_id: input.conversationGenerationId,
            customer_record_id: input.customerRecordId,
            identity_binding_confirmed_at: input.identityBindingConfirmedAt,
            cursor,
            max_results: 20,
          }),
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

  async recordCustomerIdentityBinding(binding: {
    providerContactReference: string;
    conversationGenerationId: string;
    customerRecordId: string;
    sourceVersion: string;
    confirmedAt: string;
  }): Promise<void> {
    const bindingId = `identity:${sha256(stableJson(binding))}`;
    await this.record(IDENTITY_BINDING_TOOL, {
      binding_id: bindingId,
      provider_contact_reference: binding.providerContactReference,
      conversation_generation_id: binding.conversationGenerationId,
      customer_record_id: binding.customerRecordId,
      source_version: binding.sourceVersion,
      confirmed_at: binding.confirmedAt,
    });
  }

  private async record(
    toolName: string,
    payload: Readonly<Record<string, JsonPrimitive>>,
  ): Promise<void> {
    try {
      recordResultSchema.parse(await this.callTool(toolName, payload));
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

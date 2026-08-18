import type { CustomerCapabilities } from "./capabilities.js";
import {
  validateAgentReplyPresentation,
  type CommunicationGuidelinesSnapshot,
} from "./communication-guidelines.js";
import type { CustomerFacingConfiguration } from "./config.js";
import type {
  AgentContentSnapshot,
  ConversationOutcome,
  CustomerRecordLookup,
  DestinationConversationState,
  DestinationTurnPlan,
  DestinationTurnResult,
  InboundCustomerMessage,
  RoutingHistoryEntry,
} from "./contracts.js";
import {
  DestinationResponder,
  type GroundingSource,
  validateGroundedProposal,
} from "./destination-responder.js";

type SalesConfiguration = {
  qualificationFields: string[];
  requiredQualificationFields: string[];
  conversionGoalIds: string[];
  recoveryPolicy: {
    chatDelayMinutes: number;
    emailDelayMinutes: number;
    maximumNudges: 1;
  };
};

type SupportConfiguration = {
  handoffTriggers: readonly string[];
};

export class DestinationAgent {
  constructor(
    private readonly configuration: CustomerFacingConfiguration,
    private readonly capabilities: CustomerCapabilities,
    private readonly responder: DestinationResponder,
  ) {}

  async prepare(input: {
    destination: "sales" | "support";
    conversationGenerationId: string;
    turn: InboundCustomerMessage;
    history: readonly RoutingHistoryEntry[];
    state: DestinationConversationState;
    evaluatedAt: string;
  }): Promise<DestinationTurnResult> {
    const decisionId = `agent:${input.destination}:${input.turn.eventId}`;
    if (!this.rolloutEnabled(input.destination, input.turn.policy)) {
      return this.handoff(input, decisionId, "rollout_disabled", null);
    }
    try {
      const namespace = input.destination === "sales" ? "sales" : "customer_support";
      const [content, guidelines] = await Promise.all([
        this.capabilities.getAgentContentSnapshot(namespace, input.evaluatedAt),
        this.capabilities.getCommunicationGuidelines(
          input.turn.channel,
          input.evaluatedAt,
        ),
      ]);
      if (content == null) {
        return this.handoff(input, decisionId, "content_not_ready", null);
      }
      if (input.destination === "support") {
        return await this.prepareSupport(input, decisionId, content, guidelines);
      }
      return await this.prepareSales(input, decisionId, content, guidelines);
    } catch {
      return this.handoff(input, decisionId, "capability_unavailable", null);
    }
  }

  async prepareRecoveryNudge(input: {
    turn: InboundCustomerMessage;
    text: string;
    evaluatedAt: string;
  }): Promise<{
    text: string;
    guidelinesResourceVersion: string;
    contentSnapshotId: string;
  } | null> {
    if (!input.turn.policy.salesEnabled) return null;
    const [content, guidelines] = await Promise.all([
      this.capabilities.getAgentContentSnapshot("sales", input.evaluatedAt),
      this.capabilities.getCommunicationGuidelines(
        input.turn.channel,
        input.evaluatedAt,
      ),
    ]);
    if (content == null) return null;
    const validation = validateAgentReplyPresentation({
      candidate: input.text,
      channel: input.turn.channel,
      customerUsedEmoji: input.turn.customerUsedEmoji,
      expectedResourceId: this.configuration.guidelinesResourceId,
      evaluatedAt: input.evaluatedAt,
      maxSnapshotAgeMs: this.configuration.limits.guidelinesMaxAgeMs,
      snapshot: guidelines,
    });
    return validation.approved
      ? {
          text: input.text,
          guidelinesResourceVersion: validation.resourceVersion,
          contentSnapshotId: content.snapshotId,
        }
      : null;
  }

  async revalidateReply(input: {
    destination: "sales" | "support";
    reason: Extract<DestinationTurnPlan, { status: "reply" }>["reason"];
    conversationGenerationId: string;
    turn: InboundCustomerMessage;
    state: DestinationConversationState;
    text: string;
    contentSnapshotId: string;
    guidelinesResourceVersion: string;
    evaluatedAt: string;
  }): Promise<boolean> {
    if (!this.rolloutEnabled(input.destination, input.turn.policy)) return false;
    const namespace =
      input.destination === "sales" ? "sales" : "customer_support";
    const [content, guidelines] = await Promise.all([
      this.capabilities.getAgentContentSnapshot(namespace, input.evaluatedAt),
      this.capabilities.getCommunicationGuidelines(
        input.turn.channel,
        input.evaluatedAt,
      ),
    ]);
    if (
      content?.snapshotId !== input.contentSnapshotId ||
      guidelines.resourceVersion !== input.guidelinesResourceVersion
    ) {
      return false;
    }
    if (
      input.destination === "support" &&
      input.reason !== "identity_confirmation" &&
      (input.state.support.identityBinding?.conversationGenerationId !==
        input.conversationGenerationId ||
        input.state.support.identityBinding.providerContactReference !==
          String(input.turn.contactId))
    ) {
      return false;
    }
    return validateAgentReplyPresentation({
      candidate: input.text,
      channel: input.turn.channel,
      customerUsedEmoji: input.turn.customerUsedEmoji,
      expectedResourceId: this.configuration.guidelinesResourceId,
      evaluatedAt: input.evaluatedAt,
      maxSnapshotAgeMs: this.configuration.limits.guidelinesMaxAgeMs,
      snapshot: guidelines,
    }).approved;
  }

  private async prepareSales(
    input: Parameters<DestinationAgent["prepare"]>[0],
    decisionId: string,
    content: AgentContentSnapshot,
    guidelines: CommunicationGuidelinesSnapshot,
  ): Promise<DestinationTurnResult> {
    const salesConfiguration = readSalesConfiguration(content);
    if (salesConfiguration == null) {
      return this.handoff(input, decisionId, "content_not_ready", content.snapshotId);
    }
    const currentState: DestinationConversationState = {
      ...input.state,
      sales:
        input.state.sales.conversationGenerationId ===
        input.conversationGenerationId
          ? input.state.sales
          : {
              conversationGenerationId: input.conversationGenerationId,
              qualification: {},
              selectedGoalId: null,
              recoveryNudgeSent: false,
            },
    };
    const activeInput = { ...input, state: currentState };
    const customerText = input.turn.text ?? "";
    if (negativeCustomerSentiment(customerText)) {
      return this.handoff(
        activeInput,
        decisionId,
        "negative_or_uncertain_sentiment",
        content.snapshotId,
      );
    }
    if (salesRequiresHuman(customerText)) {
      return this.handoff(
        activeInput,
        decisionId,
        "policy_requires_human",
        content.snapshotId,
        {
          crmOutcome: salesPolicyHandoffOutcome(
            decisionId,
            input.turn,
            customerText,
          ),
        },
      );
    }
    const sources = sourcesFrom(content, guidelines);
    const proposal = await this.responder.respond({
      destination: "sales",
      turn: input.turn,
      history: input.history,
      sources,
      state: currentState,
    });
    if (proposal.sentiment === "negative" || proposal.sentiment === "uncertain") {
      return this.handoff(
        activeInput,
        decisionId,
        "negative_or_uncertain_sentiment",
        content.snapshotId,
      );
    }
    const validation = validateGroundedProposal({
      destination: "sales",
      proposal,
      sources,
      customerText: input.turn.text ?? "",
      allowedQualificationFields: new Set(salesConfiguration.qualificationFields),
      allowedConversionGoals: new Set(salesConfiguration.conversionGoalIds),
      deescalationRequired: false,
    });
    if (!validation.approved || proposal.action === "handoff" || proposal.reply == null) {
      return this.handoff(input, decisionId, "grounding_failed", content.snapshotId);
    }
    const qualification = { ...currentState.sales.qualification };
    for (const [field, value] of Object.entries(proposal.qualificationUpdates)) {
      if (qualification[field]?.value === value) continue;
      qualification[field] = {
        value,
        sourceMessageId: input.turn.sourceMessageId,
        capturedAt: input.evaluatedAt,
      };
    }
    const selectedGoalId =
      proposal.conversionGoalId ?? currentState.sales.selectedGoalId;
    if (
      (currentState.sales.selectedGoalId != null &&
        proposal.conversionGoalId != null &&
        proposal.conversionGoalId !== currentState.sales.selectedGoalId) ||
      (selectedGoalId != null &&
        salesConfiguration.requiredQualificationFields.some(
          field => qualification[field] == null,
        )) ||
      (proposal.qualificationQuestionField != null &&
        qualification[proposal.qualificationQuestionField] != null)
    ) {
      return this.handoff(input, decisionId, "policy_requires_human", content.snapshotId);
    }
    const presentation = validateAgentReplyPresentation({
      candidate: proposal.reply,
      channel: input.turn.channel,
      customerUsedEmoji: input.turn.customerUsedEmoji,
      expectedResourceId: this.configuration.guidelinesResourceId,
      evaluatedAt: input.evaluatedAt,
      maxSnapshotAgeMs: this.configuration.limits.guidelinesMaxAgeMs,
      snapshot: guidelines,
    });
    if (!presentation.approved) {
      return this.handoff(input, decisionId, "policy_requires_human", content.snapshotId);
    }
    const state: DestinationConversationState = {
      ...currentState,
      sales: {
        ...currentState.sales,
        conversationGenerationId: input.conversationGenerationId,
        qualification,
        selectedGoalId,
      },
    };
    const asksQualification = proposal.reply.includes("?");
    const recoveryNudge = asksQualification && !state.sales.recoveryNudgeSent
      ? prepareRecoveryNudge({
          turn: input.turn,
          evaluatedAt: input.evaluatedAt,
          salesConfiguration,
          guidelines,
          expectedResourceId: this.configuration.guidelinesResourceId,
          maxSnapshotAgeMs: this.configuration.limits.guidelinesMaxAgeMs,
        })
      : null;
    return {
      state,
      plan: {
        decisionId,
        destination: "sales",
        status: "reply",
        reason: asksQualification
          ? "qualification_question"
          : "grounded_answer",
        text: proposal.reply,
        contentSnapshotId: content.snapshotId,
        guidelinesResourceVersion: presentation.resourceVersion,
        crmOutcome: salesOutcome(
          decisionId,
          input.turn,
          qualification,
          selectedGoalId,
        ),
        recoveryNudge,
      },
    };
  }

  private async prepareSupport(
    input: Parameters<DestinationAgent["prepare"]>[0],
    decisionId: string,
    content: AgentContentSnapshot,
    guidelines: CommunicationGuidelinesSnapshot,
  ): Promise<DestinationTurnResult> {
    const supportConfiguration = readSupportConfiguration(content);
    if (supportConfiguration == null) {
      return this.handoff(
        input,
        decisionId,
        "content_not_ready",
        content.snapshotId,
      );
    }
    const supportState = supportStateForGeneration(
      input.state.support,
      input.conversationGenerationId,
    );
    const activeInput = {
      ...input,
      state: { ...input.state, support: supportState },
    };
    if (
      supportState.deescalationLatched ||
      negativeCustomerSentiment(input.turn.text ?? "")
    ) {
      return this.deescalationHandoff(
        activeInput,
        decisionId,
        content.snapshotId,
        guidelines,
      );
    }
    if (
      commercialOrAccountAction(input.turn.text ?? "") ||
      configuredSupportHandoff(
        input.turn.text ?? "",
        supportConfiguration.handoffTriggers,
      )
    ) {
      return this.handoff(
        activeInput,
        decisionId,
        "commercial_or_account_action",
        content.snapshotId,
      );
    }
    const identity = await this.resolveSupportIdentity(activeInput);
    if (identity.kind === "handoff") {
      return this.handoff(
        activeInput,
        decisionId,
        identity.reason,
        content.snapshotId,
      );
    }
    if (identity.kind === "challenge") {
      const text = identityChallengeReply(input.turn);
      const presentation = validateAgentReplyPresentation({
        candidate: text,
        channel: input.turn.channel,
        customerUsedEmoji: input.turn.customerUsedEmoji,
        expectedResourceId: this.configuration.guidelinesResourceId,
        evaluatedAt: input.evaluatedAt,
        maxSnapshotAgeMs: this.configuration.limits.guidelinesMaxAgeMs,
        snapshot: guidelines,
      });
      if (!presentation.approved) {
        return this.handoff(input, decisionId, "policy_requires_human", content.snapshotId);
      }
      return {
        state: {
          ...activeInput.state,
          support: {
            ...activeInput.state.support,
            identityBinding: null,
            identityChallenge: identity.challenge,
          },
        },
        plan: {
          decisionId,
          destination: "support",
          status: "reply",
          reason: "identity_confirmation",
          text,
          contentSnapshotId: content.snapshotId,
          guidelinesResourceVersion: presentation.resourceVersion,
          crmOutcome: null,
          recoveryNudge: null,
        },
      };
    }

    const turn = identity.turn;
    const sources = sourcesFrom(content, guidelines);
    if (identity.record != null) sources.push(customerRecordSource(identity.record));
    const knowledge = await this.capabilities.searchCustomerKnowledge({
      query: turn.text ?? "",
      contactId: turn.contactId,
      conversationGenerationId: input.conversationGenerationId,
      customerRecordId: identity.binding.customerRecordId,
      identityBindingConfirmedAt: identity.binding.confirmedAt,
    });
    sources.push(
      ...knowledge.results.map(result => ({
        sourceId: `gbrain:${knowledge.snapshotId}:${result.sourceId}:${result.contentHash}`,
        text: result.text,
      })),
    );
    const proposal = await this.responder.respond({
      destination: "support",
      turn,
      history: input.history,
      sources,
      state: activeInput.state,
    });
    if (proposal.sentiment === "negative" || proposal.sentiment === "uncertain") {
      return this.deescalationHandoff(
        activeInput,
        decisionId,
        content.snapshotId,
        guidelines,
      );
    }
    const validation = validateGroundedProposal({
      destination: "support",
      proposal,
      sources,
      customerText: turn.text ?? "",
      allowedQualificationFields: new Set(),
      allowedConversionGoals: new Set(),
      deescalationRequired: false,
    });
    if (!validation.approved || proposal.action === "handoff" || proposal.reply == null) {
      return this.handoff(input, decisionId, "grounding_failed", content.snapshotId);
    }
    const presentation = validateAgentReplyPresentation({
      candidate: proposal.reply,
      channel: turn.channel,
      customerUsedEmoji: turn.customerUsedEmoji,
      expectedResourceId: this.configuration.guidelinesResourceId,
      evaluatedAt: input.evaluatedAt,
      maxSnapshotAgeMs: this.configuration.limits.guidelinesMaxAgeMs,
      snapshot: guidelines,
    });
    if (!presentation.approved) {
      return this.handoff(input, decisionId, "policy_requires_human", content.snapshotId);
    }
    const state: DestinationConversationState = {
      ...activeInput.state,
      support: {
        identityBinding: identity.binding,
        identityChallenge: null,
        deescalationLatched: false,
        deescalationGenerationId: input.conversationGenerationId,
      },
    };
    return {
      state,
      plan: {
        decisionId,
        destination: "support",
        status: "reply",
        reason: proposal.reply.includes("?")
          ? "qualification_question"
          : "grounded_answer",
        text: proposal.reply,
        contentSnapshotId: content.snapshotId,
        guidelinesResourceVersion: presentation.resourceVersion,
        crmOutcome: supportOutcome(decisionId, turn, identity.binding.customerRecordId),
        recoveryNudge: null,
      },
    };
  }

  private deescalationHandoff(
    input: Parameters<DestinationAgent["prepare"]>[0],
    decisionId: string,
    contentSnapshotId: string,
    guidelines: CommunicationGuidelinesSnapshot,
  ): DestinationTurnResult {
    const text = deescalationAcknowledgement(input.turn);
    const presentation = validateAgentReplyPresentation({
      candidate: text,
      channel: input.turn.channel,
      customerUsedEmoji: input.turn.customerUsedEmoji,
      expectedResourceId: this.configuration.guidelinesResourceId,
      evaluatedAt: input.evaluatedAt,
      maxSnapshotAgeMs: this.configuration.limits.guidelinesMaxAgeMs,
      snapshot: guidelines,
    });
    const state: DestinationConversationState = {
      ...input.state,
      support: {
        ...input.state.support,
        identityChallenge: null,
        deescalationLatched: true,
        deescalationGenerationId: input.conversationGenerationId,
      },
    };
    return this.handoff(
      { ...input, state },
      decisionId,
      "negative_or_uncertain_sentiment",
      contentSnapshotId,
      {
        acknowledgement: presentation.approved
          ? {
              text,
              guidelinesResourceVersion: presentation.resourceVersion,
            }
          : null,
      },
    );
  }

  private async resolveSupportIdentity(
    input: Parameters<DestinationAgent["prepare"]>[0],
  ): Promise<
    | {
        kind: "ready";
        binding: NonNullable<DestinationConversationState["support"]["identityBinding"]>;
        record: Extract<CustomerRecordLookup, { outcome: "matched" }> | null;
        turn: InboundCustomerMessage;
      }
    | {
        kind: "challenge";
        challenge: NonNullable<DestinationConversationState["support"]["identityChallenge"]>;
      }
    | {
        kind: "handoff";
        reason: "identity_unavailable" | "identity_ambiguous";
      }
  > {
    const existingBinding = input.state.support.identityBinding;
    if (
      existingBinding?.conversationGenerationId === input.conversationGenerationId &&
      existingBinding.providerContactReference === String(input.turn.contactId)
    ) {
      const record = await this.capabilities.getCustomerRecord({
        contactId: input.turn.contactId,
        email: null,
        phone: null,
        crmIdentity: `hubspot:${existingBinding.customerRecordId}`,
      });
      if (record.outcome === "matched" && record.record.recordId !== existingBinding.customerRecordId) {
        return { kind: "handoff", reason: "identity_ambiguous" };
      }
      if (record.outcome === "ambiguous") {
        return { kind: "handoff", reason: "identity_ambiguous" };
      }
      if (record.outcome === "no_match") {
        return { kind: "handoff", reason: "identity_unavailable" };
      }
      return {
        kind: "ready",
        binding: existingBinding,
        record: record.outcome === "matched" ? record : null,
        turn: input.turn,
      };
    }

    const challenge = input.state.support.identityChallenge;
    if (challenge?.conversationGenerationId === input.conversationGenerationId) {
      const submitted = identityFromText(input.turn.text ?? "");
      if (submitted.email == null && submitted.phone == null) {
        return { kind: "handoff", reason: "identity_unavailable" };
      }
      const record = await this.capabilities.getCustomerRecord({
        contactId: input.turn.contactId,
        email: submitted.email,
        phone: submitted.phone,
        crmIdentity: null,
      });
      if (record.outcome === "ambiguous") {
        return { kind: "handoff", reason: "identity_ambiguous" };
      }
      if (
        record.outcome !== "matched" ||
        record.record.recordId !== challenge.customerRecordId
      ) {
        return { kind: "handoff", reason: "identity_unavailable" };
      }
      const binding = {
        conversationGenerationId: input.conversationGenerationId,
        providerContactReference: String(input.turn.contactId),
        customerRecordId: record.record.recordId,
        sourceVersion: record.sourceVersion,
        confirmedAt: input.evaluatedAt,
      };
      return {
        kind: "ready",
        binding,
        record,
        turn: challenge.pendingTurn,
      };
    }

    const extracted = identityFromText(input.turn.text ?? "");
    const record = await this.capabilities.getCustomerRecord({
      contactId: input.turn.contactId,
      email: extracted.email ?? input.turn.identifiers.email,
      phone: extracted.phone ?? input.turn.identifiers.phone,
      crmIdentity: input.turn.identifiers.crmIdentity,
    });
    if (record.outcome === "ambiguous") {
      return { kind: "handoff", reason: "identity_ambiguous" };
    }
    if (record.outcome !== "matched") {
      return { kind: "handoff", reason: "identity_unavailable" };
    }
    if (customerIdentifiers(record).length === 0) {
      return { kind: "handoff", reason: "identity_unavailable" };
    }
    if (matchesRecordIdentity(input.turn.text ?? "", record)) {
      return {
        kind: "ready",
        binding: {
          conversationGenerationId: input.conversationGenerationId,
          providerContactReference: String(input.turn.contactId),
          customerRecordId: record.record.recordId,
          sourceVersion: record.sourceVersion,
          confirmedAt: input.evaluatedAt,
        },
        record,
        turn: input.turn,
      };
    }
    return {
      kind: "challenge",
      challenge: {
        conversationGenerationId: input.conversationGenerationId,
        customerRecordId: record.record.recordId,
        sourceVersion: record.sourceVersion,
        pendingTurn: input.turn,
      },
    };
  }

  private handoff(
    input: Parameters<DestinationAgent["prepare"]>[0],
    decisionId: string,
    reason: Extract<DestinationTurnPlan, { status: "handoff" }>["reason"],
    contentSnapshotId: string | null,
    options: {
      state?: DestinationConversationState;
      acknowledgement?: Extract<
        DestinationTurnPlan,
        { status: "handoff" }
      >["acknowledgement"];
      crmOutcome?: ConversationOutcome;
    } = {},
  ): DestinationTurnResult {
    return {
      state: options.state ?? input.state,
      plan: {
        decisionId,
        destination: input.destination,
        status: "handoff",
        reason,
        contentSnapshotId,
        guidelinesResourceVersion: null,
        crmOutcome: options.crmOutcome ??
          (reason === "rollout_disabled" || reason === "capability_unavailable"
            ? null
            : handoffOutcome(decisionId, input.destination, input.turn)),
        recoveryNudge: null,
        acknowledgement: options.acknowledgement ?? null,
      },
    };
  }

  private rolloutEnabled(
    destination: "sales" | "support",
    policy: InboundCustomerMessage["policy"],
  ): boolean {
    return destination === "sales"
      ? policy.salesEnabled
      : policy.supportEnabled;
  }
}

function sourcesFrom(
  content: AgentContentSnapshot,
  guidelines: CommunicationGuidelinesSnapshot,
): GroundingSource[] {
  return [
    ...content.versions.map(version => ({
      sourceId: `agent-content:${version.slot}:${version.versionId}`,
      text: readablePayload(version.payload),
    })),
    {
      sourceId: `communication-guidelines:${guidelines.resourceVersion}`,
      text: JSON.stringify({
        brandVoiceRules: guidelines.brandVoiceRules,
        prohibitedBehaviours: guidelines.prohibitedBehaviours,
        channelRules: guidelines.channelRules,
      }),
    },
  ];
}

function readablePayload(payload: unknown): string {
  if (typeof payload === "string") return payload;
  return JSON.stringify(payload);
}

function readSalesConfiguration(snapshot: AgentContentSnapshot): SalesConfiguration | null {
  const payload = snapshot.versions.find(
    version => version.slot === "sales_configuration",
  )?.payload;
  if (!isRecord(payload)) return null;
  const qualificationFields = stringArray(payload.qualificationFields);
  const requiredQualificationFields = stringArray(
    payload.requiredQualificationFields,
  );
  const goals = Array.isArray(payload.conversionGoals)
    ? payload.conversionGoals.filter(isRecord)
    : [];
  const conversionGoalIds = goals
    .map(goal => goal.id)
    .filter((id): id is string => typeof id === "string" && id.length > 0);
  const recovery = payload.recoveryPolicy;
  if (
    qualificationFields.length === 0 ||
    requiredQualificationFields.some(
      field => !qualificationFields.includes(field),
    ) ||
    !isRecord(recovery) ||
    !isPositiveInteger(recovery.chatDelayMinutes) ||
    !isPositiveInteger(recovery.emailDelayMinutes) ||
    recovery.maximumNudges !== 1
  ) {
    return null;
  }
  return {
    qualificationFields,
    requiredQualificationFields,
    conversionGoalIds,
    recoveryPolicy: {
      chatDelayMinutes: recovery.chatDelayMinutes,
      emailDelayMinutes: recovery.emailDelayMinutes,
      maximumNudges: 1,
    },
  };
}

function readSupportConfiguration(
  snapshot: AgentContentSnapshot,
): SupportConfiguration | null {
  const payload = snapshot.versions.find(
    version => version.slot === "question_funnel_configuration",
  )?.payload;
  if (!isRecord(payload) || !Array.isArray(payload.handoffTopics)) return null;
  const handoffTriggers = payload.handoffTopics
    .filter(isRecord)
    .flatMap(topic => stringArray(topic.triggers))
    .map(trigger => trigger.trim().toLocaleLowerCase())
    .filter(trigger => trigger.length > 0);
  return handoffTriggers.length > 0 ? { handoffTriggers } : null;
}

function prepareRecoveryNudge(input: {
  turn: InboundCustomerMessage;
  evaluatedAt: string;
  salesConfiguration: SalesConfiguration;
  guidelines: CommunicationGuidelinesSnapshot;
  expectedResourceId: string;
  maxSnapshotAgeMs: number;
}): { dueAt: string; text: string } | null {
  const body = "Would you like to continue?";
  const text = input.turn.channel === "email"
    ? `Hello,\n\n${body}\n\nBest,\nCIRQLE`
    : body;
  const validation = validateAgentReplyPresentation({
    candidate: text,
    channel: input.turn.channel,
    customerUsedEmoji: input.turn.customerUsedEmoji,
    expectedResourceId: input.expectedResourceId,
    evaluatedAt: input.evaluatedAt,
    maxSnapshotAgeMs: input.maxSnapshotAgeMs,
    snapshot: input.guidelines,
  });
  if (!validation.approved) return null;
  const delayMinutes = input.turn.channel === "email"
    ? input.salesConfiguration.recoveryPolicy.emailDelayMinutes
    : input.salesConfiguration.recoveryPolicy.chatDelayMinutes;
  return {
    dueAt: new Date(
      new Date(input.evaluatedAt).getTime() + delayMinutes * 60_000,
    ).toISOString(),
    text,
  };
}

function customerRecordSource(
  record: Extract<CustomerRecordLookup, { outcome: "matched" }>,
): GroundingSource {
  return {
    sourceId: `customer-record:${record.sourceVersion}`,
    text: JSON.stringify({
      lifecycleStage: record.record.lifecycleStage,
      profile: record.record.profile,
    }),
  };
}

function identityChallengeReply(turn: InboundCustomerMessage): string {
  const body = "For security, please confirm the email address or phone number on the account.";
  return turn.channel === "email"
    ? `Hello,\n\n${body}\n\nBest,\nCIRQLE`
    : body;
}

function deescalationAcknowledgement(turn: InboundCustomerMessage): string {
  const body =
    "I’m sorry this has been frustrating. I’ll bring in a member of our team to help.";
  return turn.channel === "email"
    ? `Hello,\n\n${body}\n\nBest,\nCIRQLE`
    : body;
}

function supportStateForGeneration(
  state: DestinationConversationState["support"],
  conversationGenerationId: string,
): DestinationConversationState["support"] {
  const belongsToGeneration =
    state.identityBinding?.conversationGenerationId ===
      conversationGenerationId ||
    state.identityChallenge?.conversationGenerationId ===
      conversationGenerationId ||
    state.deescalationGenerationId === conversationGenerationId;
  return belongsToGeneration
    ? state
    : {
        identityBinding: null,
        identityChallenge: null,
        deescalationLatched: false,
        deescalationGenerationId: conversationGenerationId,
      };
}

function customerIdentifiers(
  record: Extract<CustomerRecordLookup, { outcome: "matched" }>,
): string[] {
  return [record.record.profile.email, record.record.profile.phone]
    .filter((value): value is string => typeof value === "string")
    .map(normalizedIdentity)
    .filter(value => value.length >= 7);
}

function matchesRecordIdentity(
  text: string,
  record: Extract<CustomerRecordLookup, { outcome: "matched" }>,
): boolean {
  const expected = customerIdentifiers(record);
  const candidates = identityFromText(text);
  return [candidates.email, candidates.phone]
    .filter((value): value is string => value != null)
    .some(value => expected.includes(normalizedIdentity(value)));
}

function identityFromText(text: string): { email: string | null; phone: string | null } {
  const email = text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i)?.[0] ?? null;
  const phoneCandidate = text.match(/\+?[0-9][0-9\s().-]{6,20}/)?.[0] ?? null;
  const phoneDigits = phoneCandidate?.replace(/[^0-9]/g, "") ?? "";
  return {
    email: email?.toLowerCase() ?? null,
    phone: phoneDigits.length >= 7 ? phoneDigits : null,
  };
}

function normalizedIdentity(value: string): string {
  const trimmed = value.trim().toLowerCase();
  return trimmed.includes("@") ? trimmed : trimmed.replace(/[^0-9]/g, "");
}

function commercialOrAccountAction(text: string): boolean {
  return /\b(refund|cancel|cancellation|upgrade|downgrade|change (?:my )?plan|payment|pay|purchase|buy|price|discount|enrol|register)\b/i.test(text);
}

function configuredSupportHandoff(
  text: string,
  triggers: readonly string[],
): boolean {
  const normalized = text.toLocaleLowerCase().replace(/\s+/g, " ").trim();
  return triggers.some(trigger => normalized.includes(trigger));
}

function salesRequiresHuman(text: string): boolean {
  return (
    /\b(?:human|person|someone|representative|advisor|agent)\b/i.test(text) ||
    /\b(?:call me|phone me|call back|callback)\b/i.test(text) ||
    /\b(?:ready to pay|take my card|send (?:me )?(?:a )?payment link|i(?:'d| would) like to pay)\b/i.test(
      text,
    )
  );
}

function negativeCustomerSentiment(text: string): boolean {
  return /\b(angry|frustrated|upset|terrible|awful|unacceptable|still broken|not working|failed again)\b/i.test(text);
}

function salesOutcome(
  decisionId: string,
  turn: InboundCustomerMessage,
  qualification: DestinationConversationState["sales"]["qualification"],
  selectedGoalId: string | null,
): ConversationOutcome {
  return {
    schemaVersion: "1",
    outcomeId: decisionId,
    producer: "sales_agent",
    customer: outcomeCustomer(turn, null),
    properties: {
      customer_agent_last_owner: "sales",
      customer_agent_last_outcome: selectedGoalId ?? "qualification_in_progress",
      customer_agent_sales_qualification: JSON.stringify(qualification),
    },
    followUp: null,
  };
}

function salesPolicyHandoffOutcome(
  decisionId: string,
  turn: InboundCustomerMessage,
  customerText: string,
): ConversationOutcome {
  const base = handoffOutcome(decisionId, "sales", turn);
  const callbackRequested = /\b(?:call me|phone me|call back|callback)\b/i.test(
    customerText,
  );
  return {
    ...base,
    properties: {
      ...base.properties,
      ...(callbackRequested
        ? {
            customer_agent_sales_callback_request: customerText.slice(0, 10_000),
          }
        : {}),
    },
  };
}

function supportOutcome(
  decisionId: string,
  turn: InboundCustomerMessage,
  recordId: string,
): ConversationOutcome {
  return {
    schemaVersion: "1",
    outcomeId: decisionId,
    producer: "customer_support_agent",
    customer: outcomeCustomer(turn, recordId),
    properties: {
      customer_agent_last_owner: "support",
      customer_agent_last_outcome: "information_provided",
    },
    followUp: null,
  };
}

function handoffOutcome(
  decisionId: string,
  destination: "sales" | "support",
  turn: InboundCustomerMessage,
): ConversationOutcome {
  return {
    schemaVersion: "1",
    outcomeId: decisionId,
    producer: destination === "sales" ? "sales_agent" : "customer_support_agent",
    customer: outcomeCustomer(turn, null),
    properties: {
      customer_agent_last_owner: destination,
      customer_agent_last_outcome: "human_handoff",
    },
    followUp: null,
  };
}

function outcomeCustomer(
  turn: InboundCustomerMessage,
  recordId: string | null,
): ConversationOutcome["customer"] {
  return {
    hubspotRecordId: recordId,
    email: turn.identifiers.email,
    phone: turn.identifiers.phone,
  };
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter(
        (item): item is string => typeof item === "string" && item.length > 0,
      )
    : [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function isPositiveInteger(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) > 0;
}

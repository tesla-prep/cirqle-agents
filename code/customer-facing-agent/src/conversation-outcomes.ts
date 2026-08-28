import type {
  ConversationOutcome,
  DestinationConversationState,
  InboundCustomerMessage,
} from "./contracts.js";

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

export function salesOutcome(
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

export function supportOutcome(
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

export function handoffOutcome(
  decisionId: string,
  destination: "sales" | "support",
  turn: InboundCustomerMessage,
  handoffContext: string,
  customerRecordId: string | null,
  state: DestinationConversationState,
): ConversationOutcome {
  return {
    schemaVersion: "1",
    outcomeId: decisionId,
    producer: destination === "sales" ? "sales_agent" : "customer_support_agent",
    customer: outcomeCustomer(turn, customerRecordId),
    properties: {
      customer_agent_last_owner: destination,
      customer_agent_last_outcome: "human_handoff",
      customer_agent_handoff_note: handoffContext,
      ...(destination === "sales"
        ? {
            customer_agent_sales_qualification: JSON.stringify(
              state.sales.qualification,
            ),
            customer_agent_sales_conversion_goal:
              state.sales.selectedGoalId ?? "not_selected",
          }
        : {}),
    },
    followUp: null,
  };
}

export function formatHandoffContext(input: {
  destination: "sales" | "support";
  reason: string;
  summaryEnglish?: string | null;
  turn: InboundCustomerMessage;
  state: DestinationConversationState;
}): string {
  const qualification = Object.entries(input.state.sales.qualification)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([field, fact]) => `- ${field}: ${fact.value}`);
  const lines = [
    "Customer handoff",
    `Agent: ${input.destination === "sales" ? "Sales" : "Customer Support"}`,
    `Reason: ${handoffReason(input.reason)}`,
  ];
  if (input.summaryEnglish?.trim()) {
    lines.push(`Summary: ${input.summaryEnglish.trim()}`);
  }
  if (input.destination === "sales") {
    lines.push(
      `Conversion goal: ${input.state.sales.selectedGoalId ?? "Not selected"}`,
      "Qualification:",
      ...(qualification.length > 0 ? qualification : ["- No details collected"]),
    );
  }
  lines.push(
    "Original customer message (verbatim):",
    input.turn.text.trim(),
  );
  return lines.join("\n");
}

function handoffReason(reason: string): string {
  return ({
    explicit_human_request: "The customer requested a person.",
    callback_requested: "The customer requested a callback.",
    ready_to_pay: "The customer is ready to proceed with payment.",
    objection: "The customer raised an objection that requires a person.",
    negative_or_uncertain_sentiment:
      "The conversation has negative or uncertain sentiment.",
    commercial_or_account_action:
      "The request requires a commercial or account action.",
    identity_unavailable: "The customer identity could not be confirmed.",
    identity_ambiguous: "The customer identity is ambiguous.",
    grounding_failed: "The available approved evidence is insufficient.",
    content_not_ready: "Approved agent content is not ready.",
    capability_unavailable: "A required agent capability is unavailable.",
    policy_requires_human: "Product policy requires a person.",
    rollout_disabled: "Automated handling is disabled.",
  } as Record<string, string>)[reason] ?? "The request requires a person.";
}
